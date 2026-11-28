/**
 * D1 persistence and batching for the RH tier registry.
 */

import {
  ACCOUNT_TTL_MS,
  applyFeeObservation,
  compareTradeId,
  createAccountRecord,
  isSystemAccount,
  isTier,
  normalizeAccountId,
  normalizeL1Address,
  parseFeeRate,
  type AccountRecord,
  type L1TierRecord,
  type RawTrade,
  type Tier,
} from "../../../shared/rh_tiers/tiers";

export interface RhTierAccountRow {
  account_index: string;
  tier: Tier;
  l1_address: string | null;
  maker_rate: number | null;
  maker_updated_at: number | null;
  taker_rate: number | null;
  taker_updated_at: number | null;
  zero_streak: number;
  trades_count: number;
  needs_l1_lookup: number;
  l1_checked_at: number;
  updated_at: number;
  l1_tier?: Tier | null;
  l1_updated_at?: number | null;
}

export interface RhTierMarketRow {
  market_id: number;
  symbol: string;
  last_trade_id: string | null;
  last_trades_at: number;
  last_viewed_at: number;
  updated_at: number;
}

export interface LoadedAccounts {
  accounts: Map<string, AccountRecord>;
  l1Tiers: Map<string, L1TierRecord>;
  rows: Map<string, RhTierAccountRow>;
}

export interface ApplyTradesResult {
  processed: number;
  touched: Set<string>;
  needsL1: Set<string>;
  lastTradeId: string | null;
}

export interface IngestTradesResult extends ApplyTradesResult {
  updatedAccounts: number;
  wroteL1: number;
  marketUpdated: boolean;
}

const ACCOUNT_UPSERT_SQL = `
  INSERT INTO rh_tier_accounts (
    account_index, tier, l1_address,
    maker_rate, maker_updated_at, taker_rate, taker_updated_at,
    zero_streak, trades_count, needs_l1_lookup, l1_checked_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(account_index) DO UPDATE SET
    tier = excluded.tier,
    l1_address = COALESCE(excluded.l1_address, rh_tier_accounts.l1_address),
    maker_rate = excluded.maker_rate,
    maker_updated_at = excluded.maker_updated_at,
    taker_rate = excluded.taker_rate,
    taker_updated_at = excluded.taker_updated_at,
    zero_streak = excluded.zero_streak,
    trades_count = excluded.trades_count,
    needs_l1_lookup = CASE
      WHEN COALESCE(excluded.l1_address, rh_tier_accounts.l1_address) IS NOT NULL THEN 0
      ELSE MAX(rh_tier_accounts.needs_l1_lookup, excluded.needs_l1_lookup)
    END,
    l1_checked_at = MAX(rh_tier_accounts.l1_checked_at, excluded.l1_checked_at),
    updated_at = excluded.updated_at
  WHERE excluded.updated_at >= rh_tier_accounts.updated_at
`;

const L1_UPSERT_SQL = `
  INSERT INTO rh_tier_l1 (l1_address, tier, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(l1_address) DO UPDATE SET
    tier = excluded.tier,
    updated_at = excluded.updated_at
  WHERE excluded.updated_at >= rh_tier_l1.updated_at
`;

const MARKET_UPSERT_SQL = `
  INSERT INTO rh_tier_markets (
    market_id, symbol, last_trade_id, last_trades_at, last_viewed_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(market_id) DO UPDATE SET
    symbol = CASE
      WHEN rh_tier_markets.symbol != '' THEN rh_tier_markets.symbol
      ELSE excluded.symbol
    END,
    last_trade_id = CASE
      WHEN excluded.last_trade_id IS NULL THEN rh_tier_markets.last_trade_id
      WHEN rh_tier_markets.last_trade_id IS NULL THEN excluded.last_trade_id
      WHEN CAST(excluded.last_trade_id AS INTEGER) > CAST(rh_tier_markets.last_trade_id AS INTEGER)
        THEN excluded.last_trade_id
      ELSE rh_tier_markets.last_trade_id
    END,
    last_trades_at = MAX(rh_tier_markets.last_trades_at, excluded.last_trades_at),
    last_viewed_at = MAX(rh_tier_markets.last_viewed_at, excluded.last_viewed_at),
    updated_at = MAX(rh_tier_markets.updated_at, excluded.updated_at)
`;

const MARKET_REGISTER_SQL = `
  INSERT INTO rh_tier_markets (
    market_id, symbol, last_trade_id, last_trades_at, last_viewed_at, updated_at
  ) VALUES (?, ?, NULL, 0, 0, ?)
  ON CONFLICT(market_id) DO UPDATE SET
    symbol = excluded.symbol,
    updated_at = MAX(rh_tier_markets.updated_at, excluded.updated_at)
  WHERE rh_tier_markets.symbol != excluded.symbol
    AND excluded.symbol != ''
`;

const MARKET_SYNC_KEY = "rh_tier_markets_sync_at";
const L1_QUEUE_TTL_MS = 60_000;
const L1_QUEUE_CACHE_LIMIT = 512;

/** Keep the shared L1 tier fresh hourly without rewriting it on every trade. */
export const L1_REFRESH_MS = 60 * 60_000;
/** Do not re-queue an account whose L1 lookup recently returned no address. */
export const L1_ABSENT_COOLDOWN_MS = 24 * 60 * 60_000;

const touchedQueue = new Map<string, number>();

function pruneTouchedQueue(now: number): void {
  if (touchedQueue.size < L1_QUEUE_CACHE_LIMIT) return;

  for (const [accountId, queuedAt] of touchedQueue) {
    if (now - queuedAt >= L1_QUEUE_TTL_MS) touchedQueue.delete(accountId);
  }

  while (touchedQueue.size >= L1_QUEUE_CACHE_LIMIT) {
    const oldest = touchedQueue.keys().next();
    if (oldest.done) break;
    touchedQueue.delete(oldest.value);
  }
}

export function resetL1QueueState(): void {
  touchedQueue.clear();
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function accountRecordFromRow(row: RhTierAccountRow): AccountRecord {
  const record: AccountRecord = {
    tier: isTier(row.tier) ? row.tier : "unknown",
    zeroStreak: Number.isFinite(row.zero_streak) ? Number(row.zero_streak) : 0,
    trades: Number.isFinite(row.trades_count) ? Number(row.trades_count) : 0,
    updatedAt: Number.isFinite(row.updated_at) ? Number(row.updated_at) : 0,
  };

  if (row.l1_address) record.l1 = row.l1_address;
  const makerRate = numberOrNull(row.maker_rate);
  if (makerRate !== null) record.makerRate = makerRate;
  const makerUpdatedAt = numberOrNull(row.maker_updated_at);
  if (makerUpdatedAt !== null) record.makerUpdatedAt = makerUpdatedAt;
  const takerRate = numberOrNull(row.taker_rate);
  if (takerRate !== null) record.takerRate = takerRate;
  const takerUpdatedAt = numberOrNull(row.taker_updated_at);
  if (takerUpdatedAt !== null) record.takerUpdatedAt = takerUpdatedAt;

  return record;
}

export async function loadAccountsWithL1(
  db: D1Database,
  accountIds: string[],
): Promise<LoadedAccounts> {
  const accounts = new Map<string, AccountRecord>();
  const l1Tiers = new Map<string, L1TierRecord>();
  const rows = new Map<string, RhTierAccountRow>();

  const unique = [...new Set(accountIds.filter((id) => id.length > 0))];
  for (const ids of chunk(unique, 80)) {
    if (ids.length === 0) continue;
    const placeholders = ids.map(() => "?").join(",");
    const result = await db
      .prepare(
        `SELECT
           a.account_index, a.tier, a.l1_address,
           a.maker_rate, a.maker_updated_at, a.taker_rate, a.taker_updated_at,
           a.zero_streak, a.trades_count, a.needs_l1_lookup, a.l1_checked_at, a.updated_at,
           l.tier AS l1_tier, l.updated_at AS l1_updated_at
         FROM rh_tier_accounts a
         LEFT JOIN rh_tier_l1 l ON a.l1_address = l.l1_address
         WHERE a.account_index IN (${placeholders})`,
      )
      .bind(...ids)
      .all<RhTierAccountRow>();

    for (const row of result.results ?? []) {
      const id = String(row.account_index);
      rows.set(id, row);
      accounts.set(id, accountRecordFromRow(row));
      if (row.l1_address && row.l1_tier && isTier(row.l1_tier)) {
        l1Tiers.set(row.l1_address, {
          tier: row.l1_tier,
          updatedAt: Number.isFinite(row.l1_updated_at) ? Number(row.l1_updated_at) : 0,
        });
      }
    }
  }

  return { accounts, l1Tiers, rows };
}

function normalizeTradeTimestamp(raw: unknown, now: number): number {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(value) || value <= 0) return now;

  // RH returns milliseconds today, but accept seconds for compatibility.
  const timestampMs = value < 1e12 ? value * 1000 : value;
  return Math.min(now, timestampMs);
}

function normalizeTrade(
  raw: RawTrade,
  now: number = Date.now(),
): {
  id: string;
  makerId: string;
  takerId: string;
  makerRate: number;
  takerRate: number;
  timestamp: number;
} | null {
  if (raw.type !== undefined && raw.type !== null && raw.type !== "trade") return null;
  if (typeof raw.is_maker_ask !== "boolean") return null;

  const askId = normalizeAccountId(raw.ask_account_id);
  const bidId = normalizeAccountId(raw.bid_account_id);
  const id = normalizeAccountId(raw.trade_id_str || raw.trade_id);
  if (!askId || !bidId || !id) return null;

  return {
    id,
    makerId: raw.is_maker_ask ? askId : bidId,
    takerId: raw.is_maker_ask ? bidId : askId,
    makerRate: parseFeeRate(raw.maker_fee),
    takerRate: parseFeeRate(raw.taker_fee),
    timestamp: normalizeTradeTimestamp(raw.timestamp, now),
  };
}

export function selectNewTrades(trades: RawTrade[], lastTradeId: string | null): RawTrade[] {
  const selected: RawTrade[] = [];

  for (const trade of trades) {
    const id = normalizeAccountId(trade.trade_id_str || trade.trade_id);
    if (!id || compareTradeId(id, lastTradeId) <= 0) continue;
    selected.push(trade);
  }

  selected.sort((a, b) =>
    compareTradeId(
      normalizeAccountId(a.trade_id_str || a.trade_id),
      normalizeAccountId(b.trade_id_str || b.trade_id),
    ),
  );

  return selected;
}

/**
 * Apply trades to an in-memory account map. Trade ids must already be filtered
 * against the market cursor (or pass `minTradeId` here).
 */
export function applyTradesToRecords(
  accounts: Map<string, AccountRecord>,
  l1Tiers: Map<string, L1TierRecord>,
  trades: RawTrade[],
  now: number,
  minTradeId: string | null = null,
): ApplyTradesResult {
  const touched = new Set<string>();
  const needsL1 = new Set<string>();
  let processed = 0;
  let lastTradeId = minTradeId;
  let previousId: string | null = null;

  const ordered = selectNewTrades(trades, minTradeId);

  for (const raw of ordered) {
    const trade = normalizeTrade(raw, now);
    if (!trade) continue;

    if (previousId !== null && compareTradeId(trade.id, previousId) <= 0) continue;
    previousId = trade.id;

    const apply = (accountId: string, role: "maker" | "taker", rate: number): void => {
      if (isSystemAccount(accountId)) return;

      // A new in-memory record starts at the trade time, not at "now"; an old
      // trade from a quiet market must not gain a fresh 14-day TTL.
      const current = accounts.get(accountId) ?? createAccountRecord(trade.timestamp);
      const next = applyFeeObservation(current, role, rate, trade.timestamp);
      accounts.set(accountId, next);
      touched.add(accountId);

      if (next.l1 && next.tier !== "unknown" && next.tier !== "system") {
        // Never let an older observation roll an L1 tier back in memory. Use
        // next.updatedAt (the account's latest observation) rather than this
        // trade's timestamp, which can be older on a quiet market.
        const previousL1 = l1Tiers.get(next.l1);
        if (!previousL1 || next.updatedAt >= previousL1.updatedAt) {
          l1Tiers.set(next.l1, { tier: next.tier, updatedAt: next.updatedAt });
        }
      } else if (
        !next.l1 &&
        (next.tier === "unknown" || next.tier === "premium" || next.tier === "plus")
      ) {
        // Paid accounts without an L1 address are just as valuable for building
        // the L1 registry as unknown accounts.
        needsL1.add(accountId);
      }
    };

    apply(trade.makerId, "maker", trade.makerRate);
    apply(trade.takerId, "taker", trade.takerRate);
    processed += 1;
    lastTradeId = trade.id;
  }

  return { processed, touched, needsL1, lastTradeId };
}

function recordChanged(previous: AccountRecord | undefined, next: AccountRecord): boolean {
  if (!previous) return true;
  if (previous.tier !== next.tier) return true;
  if (previous.makerRate !== next.makerRate) return true;
  if (previous.takerRate !== next.takerRate) return true;
  if (previous.zeroStreak !== next.zeroStreak) return true;
  // Keep the row fresh only when a new observation actually advanced the
  // account timestamp. An old trade rejected by applyFeeObservation must not
  // trigger a heartbeat rewrite of the same row.
  return next.updatedAt - previous.updatedAt >= 6 * 60 * 60_000;
}

async function writeStatements(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (const batch of chunk(statements, 100)) {
    if (batch.length > 0) await db.batch(batch);
  }
}

export async function ingestTradesBatch(
  db: D1Database,
  marketId: number,
  symbol: string,
  trades: RawTrade[],
  now: number = Date.now(),
): Promise<IngestTradesResult> {
  const market = await getMarketRow(db, marketId);
  const lastTradeId = market?.last_trade_id ?? null;
  const selected = selectNewTrades(trades, lastTradeId);

  const involved = new Set<string>();
  for (const raw of selected) {
    const trade = normalizeTrade(raw);
    if (!trade) continue;
    involved.add(trade.makerId);
    involved.add(trade.takerId);
  }

  const loaded = await loadAccountsWithL1(db, [...involved]);
  const { accounts, l1Tiers, rows } = loaded;
  const previousL1Tiers = new Map(loaded.l1Tiers);
  const result = applyTradesToRecords(accounts, l1Tiers, selected, now, lastTradeId);

  const statements: D1PreparedStatement[] = [];
  let updatedAccounts = 0;
  let wroteL1 = 0;

  const accountStmt = db.prepare(ACCOUNT_UPSERT_SQL);
  const l1Stmt = db.prepare(L1_UPSERT_SQL);

  for (const accountId of result.touched) {
    if (isSystemAccount(accountId)) continue;

    const next = accounts.get(accountId);
    if (!next) continue;

    const previousRow = rows.get(accountId);
    const previous = previousRow ? accountRecordFromRow(previousRow) : undefined;
    const previousNeedsL1 = previousRow?.needs_l1_lookup ?? 0;
    const previousCheckedAt = previousRow?.l1_checked_at ?? 0;
    // An empty L1 lookup is authoritative for a while: do not keep re-queueing
    // the same paid account on every new trade.
    const recentlyCheckedAbsent =
      previousNeedsL1 === 0 &&
      previousCheckedAt > 0 &&
      now - previousCheckedAt < L1_ABSENT_COOLDOWN_MS;
    const needsL1 = next.l1
      ? 0
      : previousNeedsL1 === 1 || (result.needsL1.has(accountId) && !recentlyCheckedAbsent)
        ? 1
        : 0;
    const needsL1Changed = needsL1 !== previousNeedsL1;

    if (!recordChanged(previous, next) && !needsL1Changed) continue;

    updatedAccounts += 1;
    statements.push(
      accountStmt.bind(
        accountId,
        next.tier,
        next.l1 ?? null,
        next.makerRate ?? null,
        next.makerUpdatedAt ?? null,
        next.takerRate ?? null,
        next.takerUpdatedAt ?? null,
        next.zeroStreak,
        next.trades,
        needsL1 ? 1 : 0,
        previousRow?.l1_checked_at ?? 0,
        next.updatedAt,
      ),
    );
  }

  // Persist L1 inheritance on change and refresh it hourly while active so the
  // 14d TTL does not expire a tier that is still being observed.
  const touchedL1 = new Set<string>();
  for (const accountId of result.touched) {
    const record = accounts.get(accountId);
    if (record?.l1 && record.tier !== "unknown" && record.tier !== "system") {
      touchedL1.add(record.l1);
    }
  }

  for (const l1 of touchedL1) {
    const l1Record = l1Tiers.get(l1);
    if (!l1Record) continue;
    const previous = previousL1Tiers.get(l1);
    if (!previous) {
      wroteL1 += 1;
      statements.push(l1Stmt.bind(l1, l1Record.tier, l1Record.updatedAt));
      continue;
    }

    // A trade timestamp can be older than the L1 row loaded from D1 (another
    // market may have observed it more recently), so never write backwards.
    // Same-tier observations only refresh the row hourly to keep the 14d TTL
    // alive without rewriting every market maker on every trade batch.
    const tierChanged = l1Record.tier !== previous.tier && l1Record.updatedAt >= previous.updatedAt;
    const refreshDue = l1Record.updatedAt - previous.updatedAt >= L1_REFRESH_MS;

    if (tierChanged || refreshDue) {
      wroteL1 += 1;
      statements.push(l1Stmt.bind(l1, l1Record.tier, l1Record.updatedAt));
    }
  }

  const nextLastTradeId = result.lastTradeId ?? lastTradeId;
  statements.push(
    db.prepare(MARKET_UPSERT_SQL).bind(marketId, symbol, nextLastTradeId, now, 0, now),
  );

  await writeStatements(db, statements);

  return {
    ...result,
    lastTradeId: nextLastTradeId,
    updatedAccounts,
    wroteL1,
    marketUpdated: true,
  };
}

export async function getMarketRow(
  db: D1Database,
  marketId: number,
): Promise<RhTierMarketRow | null> {
  return await db
    .prepare("SELECT * FROM rh_tier_markets WHERE market_id = ?")
    .bind(marketId)
    .first<RhTierMarketRow>();
}

export async function queueL1Lookups(
  db: D1Database,
  accountIds: string[],
  now: number = Date.now(),
): Promise<number> {
  pruneTouchedQueue(now);

  const statements: D1PreparedStatement[] = [];
  const stmt = db.prepare(`
    INSERT INTO rh_tier_accounts (
      account_index, tier, l1_address,
      maker_rate, maker_updated_at, taker_rate, taker_updated_at,
      zero_streak, trades_count, needs_l1_lookup, l1_checked_at, updated_at
    ) VALUES (?, 'unknown', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, 0)
    ON CONFLICT(account_index) DO UPDATE SET
      needs_l1_lookup = 1
    WHERE rh_tier_accounts.l1_address IS NULL
      AND rh_tier_accounts.needs_l1_lookup = 0
      AND rh_tier_accounts.l1_checked_at < ?
  `);

  const absentCutoff = now - L1_ABSENT_COOLDOWN_MS;
  let queued = 0;
  for (const accountId of accountIds) {
    if (!accountId || isSystemAccount(accountId)) continue;
    const previous = touchedQueue.get(accountId);
    if (previous !== undefined && now - previous < L1_QUEUE_TTL_MS) continue;
    touchedQueue.set(accountId, now);
    statements.push(stmt.bind(accountId, absentCutoff));
    queued += 1;
  }

  if (statements.length > 0) await writeStatements(db, statements);
  return queued;
}

export async function pickL1LookupBatch(
  db: D1Database,
  limit: number,
  retryMs: number,
  now: number = Date.now(),
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT account_index
       FROM rh_tier_accounts
       WHERE l1_address IS NULL
         AND needs_l1_lookup = 1
         AND l1_checked_at < ?
       ORDER BY
         CASE WHEN tier IN ('premium', 'plus') THEN 0 ELSE 1 END,
         l1_checked_at ASC
       LIMIT ?`,
    )
    .bind(now - retryMs, Math.max(1, limit))
    .all<{ account_index: string }>();

  return (result.results ?? []).map((row) => String(row.account_index));
}

export async function saveL1Result(
  db: D1Database,
  accountId: string,
  rawL1: string | null,
  now: number = Date.now(),
): Promise<void> {
  const l1 = normalizeL1Address(rawL1);
  const account = await db
    .prepare("SELECT tier, l1_address, updated_at FROM rh_tier_accounts WHERE account_index = ?")
    .bind(accountId)
    .first<{ tier: Tier; l1_address: string | null; updated_at: number }>();

  if (!l1) {
    await db
      .prepare(
        `UPDATE rh_tier_accounts
         SET l1_checked_at = ?, needs_l1_lookup = 0
         WHERE account_index = ?`,
      )
      .bind(now, accountId)
      .run();
    return;
  }

  const accountTier = account?.tier ?? "unknown";
  const accountFresh = account !== null && now - (account.updated_at ?? 0) <= ACCOUNT_TTL_MS;
  const accountTierConfirmed =
    accountFresh &&
    (accountTier === "premium" || accountTier === "plus" || accountTier === "standard");

  // Never materialize an inherited L1 tier into the account row: effectiveTier
  // resolves it from rh_tier_l1 dynamically, so an L1 downgrade propagates
  // immediately instead of leaving a 14-day "zombie" Premium on subaccounts.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE rh_tier_accounts
         SET l1_address = ?,
             needs_l1_lookup = 0,
             l1_checked_at = ?
         WHERE account_index = ?`,
      )
      .bind(l1, now, accountId),
  ];

  // Only a direct, fresh account observation may refresh the shared L1 tier,
  // and it must carry the observation time (not the lookup time) so resolving
  // an address never extends the 14-day TTL by itself.
  if (account && accountTierConfirmed) {
    statements.push(db.prepare(L1_UPSERT_SQL).bind(l1, accountTier, account.updated_at));
  }

  await writeStatements(db, statements);
}

/** Defer a transient L1 lookup failure without dropping it from the queue. */
export async function markL1Retry(
  db: D1Database,
  accountId: string,
  now: number = Date.now(),
): Promise<void> {
  await db
    .prepare("UPDATE rh_tier_accounts SET l1_checked_at = ? WHERE account_index = ?")
    .bind(now, accountId)
    .run();
}

export async function getMarketSyncAt(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT updated_at FROM bot_system_metrics WHERE key = ?")
    .bind(MARKET_SYNC_KEY)
    .first<{ updated_at: number }>();
  const value = Number(row?.updated_at);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export async function saveMarketSyncAt(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bot_system_metrics (key, value_json, updated_at)
       VALUES (?, '{}', ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = MAX(bot_system_metrics.updated_at, excluded.updated_at)`,
    )
    .bind(MARKET_SYNC_KEY, now)
    .run();
}

export async function upsertMarkets(
  db: D1Database,
  markets: Array<{ market_id: number; symbol: string }>,
  now: number = Date.now(),
): Promise<number> {
  if (markets.length === 0) return 0;
  const stmt = db.prepare(MARKET_REGISTER_SQL);
  const statements = markets.map((market) => stmt.bind(market.market_id, market.symbol, now));
  await writeStatements(db, statements);
  return markets.length;
}

export async function listMarketsForHarvest(
  db: D1Database,
  limit: number,
  now: number = Date.now(),
): Promise<RhTierMarketRow[]> {
  const viewedCutoff = now - 15 * 60_000;
  const result = await db
    .prepare(
      `SELECT market_id, symbol, last_trade_id, last_trades_at, last_viewed_at, updated_at
       FROM rh_tier_markets
       ORDER BY
         CASE WHEN last_viewed_at >= ? THEN 0 ELSE 1 END,
         last_trades_at ASC
       LIMIT ?`,
    )
    .bind(viewedCutoff, Math.max(1, limit))
    .all<RhTierMarketRow>();
  return result.results ?? [];
}

export async function touchMarketViewed(
  db: D1Database,
  marketId: number,
  symbol: string | null,
  now: number = Date.now(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO rh_tier_markets (
        market_id, symbol, last_trade_id, last_trades_at, last_viewed_at, updated_at
      ) VALUES (?, ?, NULL, 0, ?, ?)
      ON CONFLICT(market_id) DO UPDATE SET
        symbol = CASE
          WHEN rh_tier_markets.symbol != '' THEN rh_tier_markets.symbol
          ELSE excluded.symbol
        END,
        last_viewed_at = MAX(rh_tier_markets.last_viewed_at, excluded.last_viewed_at),
        updated_at = MAX(rh_tier_markets.updated_at, excluded.updated_at)`,
    )
    .bind(marketId, symbol || "", now, now)
    .run();
}
