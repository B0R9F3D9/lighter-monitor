import type {
  AccountQuery,
  CheckerNetwork,
  LighterTrade,
  ParsedTradeView,
  PositionFundingRecord,
  WithdrawalRecord,
} from "./types";

export interface TradeBatchInput {
  trades: LighterTrade[];
  accountIndex?: number | null;
  accountIndices?: number[];
  network?: CheckerNetwork | null;
  l1Address?: string;
  fileName?: string;
  totalFundingUsd?: number | null;
  fundingByMarketId?: Map<number, number>;
  fundingBySymbol?: Map<string, number>;
  funding_history?: PositionFundingRecord[];
  withdrawals?: WithdrawalRecord[];
}

export interface StitchedTradesResult {
  trades: LighterTrade[];
  accountIndices: number[];
  primaryAccountIndex: number | null;
  network: CheckerNetwork | null;
  l1Address?: string;
  totalRawTradesCount: number;
  duplicateTradesCount: number;
  fileCount: number;
  fileNames: string[];
  totalFundingUsd?: number | null;
  fundingByMarketId?: Map<number, number>;
  fundingBySymbol?: Map<string, number>;
  funding_history?: PositionFundingRecord[];
  hasFundingHistory?: boolean;
  withdrawals?: WithdrawalRecord[];
  hasWithdrawals?: boolean;
}

/**
 * Normalizes timestamp into milliseconds (handles both sec and ms).
 */
export function normalizeTimestampMs(ts: number): number {
  if (!ts || isNaN(ts)) return 0;
  // If timestamp is less than 1e11, it is in seconds (e.g. 1727865600)
  return ts < 1e11 ? ts * 1000 : ts;
}

/**
 * Funding settlements can arrive a few seconds after the closing fill.
 * A small grace window prevents that funding from being stranded on the next
 * trade/cycle or dropped entirely.
 */
const FUNDING_SETTLEMENT_LAG_MS = 60_000;

const STATIC_MARKET_MAP: Record<CheckerNetwork, Record<number, string>> = {
  rh: {
    0: "ETH",
    1: "BTC",
    2: "HYPE",
    3: "SOL",
    4: "ZEC",
    5: "LIT",
    6: "XRP",
    7: "NEAR",
    8: "VVV",
    9: "SUI",
    10: "AAPL",
    11: "AMZN",
    12: "GOOGL",
    13: "META",
    14: "MSFT",
    15: "NVDA",
    16: "TSLA",
    17: "ORCL",
    18: "SPCX",
    19: "BABA",
    20: "BE",
    22: "USO",
    23: "COIN",
    24: "CRCL",
    25: "QQQ",
    26: "SPY",
    27: "SGOV",
    28: "SLV",
    29: "AMD",
    30: "INTC",
    31: "MU",
    33: "CRWV",
    34: "PLTR",
    35: "SOXL",
    36: "CASHCAT",
    37: "SKHY",
    38: "ANTHROPIC",
    39: "ANSEM",
    40: "XAU",
    41: "XAG",
    42: "OPENAI",
    43: "SHEIN",
    44: "PONS",
    45: "AI",
    46: "TSM",
    53: "SMCI",
  },
  mainnet: {
    0: "ETH",
    1: "BTC",
    2: "SOL",
    6: "WLD",
    7: "XRP",
    10: "NEAR",
    16: "SUI",
    24: "HYPE",
    90: "ZEC",
    92: "XAU",
    93: "XAG",
    108: "HOOD",
    109: "COIN",
    110: "NVDA",
    111: "PLTR",
    112: "TSLA",
    113: "AAPL",
    114: "AMZN",
    115: "MSFT",
    116: "GOOGL",
    117: "META",
    120: "LIT",
    128: "SPY",
    129: "QQQ",
    137: "INTC",
    138: "AMD",
    164: "MU",
    165: "ORCL",
    168: "TSM",
    177: "BABA",
    193: "ANTHROPIC",
    194: "SPCX",
    196: "BE",
    197: "SOXL",
    216: "SKHY",
    221: "CASHCAT",
    230: "SHEIN",
    231: "PONS",
    232: "AI",
  },
};

export function getStaticMarketMap(network: CheckerNetwork): Map<number, string> {
  const map = new Map<number, string>();
  const staticEntries = STATIC_MARKET_MAP[network] || {};
  for (const [id, symbol] of Object.entries(staticEntries)) {
    map.set(Number(id), symbol);
  }
  return map;
}

/**
 * Processes trades and hourly funding history by market, accumulating funding during position holding periods
 * and writing funding amounts to closing trades proportionally to the closed position size relative to total position.
 *
 * If no funding history is provided (e.g. raw trading API files or files without funding history),
 * sets fundingUsd to null for all trades so that DOM renderers display a dash ("—").
 */
export function processTradesFundingHistory(
  trades: ParsedTradeView[],
  fundingHistory?: PositionFundingRecord[],
): {
  trades: ParsedTradeView[];
  totalFundingUsd: number | null;
  hasFundingHistory: boolean;
} {
  if (!fundingHistory || fundingHistory.length === 0) {
    for (const t of trades) {
      if (t.fundingUsd === undefined) {
        t.fundingUsd = null;
      }
      t.isClose = false;
    }
    return {
      trades,
      totalFundingUsd: null,
      hasFundingHistory: false,
    };
  }

  // Group trades and funding records by market identifier (marketId or marketSymbol)
  const tradesByMarket = new Map<string, ParsedTradeView[]>();
  for (const t of trades) {
    // Use nullish coalescing: marketId === 0 is a valid ETH market.
    const key = String(t.marketId ?? t.marketSymbol ?? "default");
    let list = tradesByMarket.get(key);
    if (!list) {
      list = [];
      tradesByMarket.set(key, list);
    }
    list.push(t);
  }

  const fundingsByMarket = new Map<string, PositionFundingRecord[]>();
  for (const f of fundingHistory) {
    // Use nullish coalescing: market_id === 0 is a valid ETH market.
    const key = String(f.market_id ?? "default");
    let list = fundingsByMarket.get(key);
    if (!list) {
      list = [];
      fundingsByMarket.set(key, list);
    }
    list.push(f);
  }

  let totalFundingUsd = 0;

  for (const [marketKey, mTrades] of tradesByMarket.entries()) {
    // Sort trades chronologically ascending (earliest to latest) for accurate position lifecycle
    mTrades.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      const aMicro = a.raw?.transaction_time ?? 0;
      const bMicro = b.raw?.transaction_time ?? 0;
      if (aMicro !== bMicro) return aMicro - bMicro;
      const aId = a.tradeIdNum ?? (Number(a.tradeId) || 0);
      const bId = b.tradeIdNum ?? (Number(b.tradeId) || 0);
      return aId - bId;
    });

    const mFundings = fundingsByMarket.get(marketKey) || [];
    mFundings.sort((a, b) => normalizeTimestampMs(a.timestamp) - normalizeTimestampMs(b.timestamp));

    let currentPosition = 0;
    let accumulatedFunding = 0;
    let fundIdx = 0;

    const ingestFundingUntil = (cutoffMs: number) => {
      while (
        fundIdx < mFundings.length &&
        normalizeTimestampMs(mFundings[fundIdx].timestamp) <= cutoffMs
      ) {
        const f = mFundings[fundIdx];
        const changeVal = parseFloat(String(f.change)) || 0;
        accumulatedFunding += changeVal;

        // If current position was flat and funding record indicates active position, initialize
        if (currentPosition === 0 && f.position_size && f.position_side) {
          const pSize = parseFloat(String(f.position_size)) || 0;
          if (pSize > 0) {
            currentPosition = f.position_side === "short" ? -pSize : pSize;
          }
        }
        fundIdx++;
      }
    };

    for (let tradeIdx = 0; tradeIdx < mTrades.length; tradeIdx++) {
      const trade = mTrades[tradeIdx];
      const nextTrade = mTrades[tradeIdx + 1];

      // First ingest funding up to the fill so a position opened before the
      // loaded history can initialize currentPosition before close detection.
      ingestFundingUntil(trade.timestampMs);

      const tradeDelta = trade.side === "BUY" ? trade.size : -trade.size;
      const isReducing =
        (currentPosition > 0 && tradeDelta < 0) || (currentPosition < 0 && tradeDelta > 0);
      const isFullClose = isReducing && Math.abs(currentPosition + tradeDelta) <= 1e-6;

      // Apply the grace window only on a full close-to-zero fill; partial trims
      // and flips keep their cutoff at fill time, otherwise a flip just before
      // the hour pulls the new position's funding back into the old close.
      if (isFullClose) {
        const lagCutoff = trade.timestampMs + FUNDING_SETTLEMENT_LAG_MS;
        const nextTradeCutoff = nextTrade
          ? Math.max(trade.timestampMs, nextTrade.timestampMs - 1)
          : Infinity;
        ingestFundingUntil(Math.min(lagCutoff, nextTradeCutoff));
      }

      // Check if trade closes part or all of the current position
      if (currentPosition > 0 && tradeDelta < 0) {
        // Closing or reducing Long position (SELL)
        const prevPos = currentPosition;
        const closedSize = Math.min(trade.size, prevPos);
        const fraction = prevPos > 0 ? closedSize / prevPos : 0;
        const fundingForTrade = accumulatedFunding * fraction;

        accumulatedFunding -= fundingForTrade;
        trade.fundingUsd = fundingForTrade;
        trade.isClose = true;
        totalFundingUsd += fundingForTrade;
        currentPosition += tradeDelta;
      } else if (currentPosition < 0 && tradeDelta > 0) {
        // Closing or reducing Short position (BUY)
        const prevPos = Math.abs(currentPosition);
        const closedSize = Math.min(trade.size, prevPos);
        const fraction = prevPos > 0 ? closedSize / prevPos : 0;
        const fundingForTrade = accumulatedFunding * fraction;

        accumulatedFunding -= fundingForTrade;
        trade.fundingUsd = fundingForTrade;
        trade.isClose = true;
        totalFundingUsd += fundingForTrade;
        currentPosition += tradeDelta;
      } else if (currentPosition === 0 && accumulatedFunding !== 0) {
        // Trade occurs after funding was accumulated on a position opened before our trade window
        trade.fundingUsd = accumulatedFunding;
        trade.isClose = true;
        totalFundingUsd += accumulatedFunding;
        accumulatedFunding = 0;
        currentPosition += tradeDelta;
      } else {
        // Opening a new position or scaling into existing position
        trade.fundingUsd = null;
        trade.isClose = false;
        currentPosition += tradeDelta;
      }

      // Kill float dust from fractional fills so the next opening fill is not
      // misclassified as a close (e.g. 0.1 + 0.2 - 0.3).
      if (Math.abs(currentPosition) <= 1e-9) currentPosition = 0;
      if (Math.abs(accumulatedFunding) <= 1e-9) accumulatedFunding = 0;
    }
  }

  return {
    trades,
    totalFundingUsd,
    hasFundingHistory: true,
  };
}

/**
 * Safely parses exchange fees to USD amount.
 * In Lighter API, trade maker_fee and taker_fee are integer rates scaled by 1,000,000 (1e6):
 * 120 = 1.2 bps (0.012%), 28 = 0.28 bps (0.0028%), 500 = 5 bps (0.05%), 10000 = 100 bps (1%).
 * Floating-point values (e.g. from mock trades) are treated as pre-computed USD fees.
 */
export function parseFeeUsd(rawFee: number | undefined | null, usdValue = 0): number {
  if (rawFee === undefined || rawFee === null || isNaN(rawFee)) {
    return 0;
  }
  // Floating point values are already denominated in USD (e.g. mock trades in tests).
  // Keep the sign: negative maker fees are rebates and must improve PnL.
  if (!Number.isInteger(rawFee)) {
    return rawFee;
  }
  if (!usdValue || isNaN(usdValue) || usdValue <= 0) {
    return 0;
  }
  // In Lighter zk-rollup API, fee rates are represented in parts per million (1e6).
  return (rawFee / 1_000_000) * usdValue;
}

/**
 * Normalizes an account query (single number, array, or Set) into a Set of numbers.
 */
function toAccountSet(query?: AccountQuery | null): Set<number> {
  const set = new Set<number>();
  if (query == null) return set;
  if (query instanceof Set) {
    for (const v of query) {
      const n = Number(v);
      if (!isNaN(n)) set.add(n);
    }
    return set;
  }
  if (Array.isArray(query)) {
    for (const v of query) {
      const n = Number(v);
      if (!isNaN(n)) set.add(n);
    }
    return set;
  }
  const n = Number(query);
  if (!isNaN(n)) set.add(n);
  return set;
}

/**
 * Detects user account index(es) from raw trades.
 * Analyzes ask_account_pnl/bid_account_pnl (which Lighter API provides only for the queried account),
 * client ID presence, and trade frequency while filtering out system pools.
 */
export function detectUserAccounts(trades: LighterTrade[]): number[] {
  if (!trades || trades.length === 0) return [];

  const appearanceCounts = new Map<number, number>();
  const pnlCounts = new Map<number, number>();
  const clientOrderCounts = new Map<number, number>();

  for (const t of trades) {
    const askAcc = Number(t.ask_account_id);
    const bidAcc = Number(t.bid_account_id);

    // Track appearances for valid user accounts (filtering out system pools > 100B)
    if (!isNaN(askAcc) && askAcc > 0 && askAcc < 100_000_000_000) {
      appearanceCounts.set(askAcc, (appearanceCounts.get(askAcc) || 0) + 1);
    }
    if (!isNaN(bidAcc) && bidAcc > 0 && bidAcc < 100_000_000_000) {
      appearanceCounts.set(bidAcc, (appearanceCounts.get(bidAcc) || 0) + 1);
    }

    // PnL analysis: check for non-zero or single-sided PnL
    const hasAskPnl =
      t.ask_account_pnl !== undefined && t.ask_account_pnl !== null && t.ask_account_pnl !== "";
    const hasBidPnl =
      t.bid_account_pnl !== undefined && t.bid_account_pnl !== null && t.bid_account_pnl !== "";

    const askPnlVal = hasAskPnl ? parseFloat(t.ask_account_pnl!) : 0;
    const bidPnlVal = hasBidPnl ? parseFloat(t.bid_account_pnl!) : 0;

    if (hasAskPnl && (!hasBidPnl || (askPnlVal !== 0 && bidPnlVal === 0))) {
      if (!isNaN(askAcc) && askAcc > 0 && askAcc < 100_000_000_000) {
        pnlCounts.set(askAcc, (pnlCounts.get(askAcc) || 0) + 1);
      }
    }
    if (hasBidPnl && (!hasAskPnl || (bidPnlVal !== 0 && askPnlVal === 0))) {
      if (!isNaN(bidAcc) && bidAcc > 0 && bidAcc < 100_000_000_000) {
        pnlCounts.set(bidAcc, (pnlCounts.get(bidAcc) || 0) + 1);
      }
    }

    // Client ID presence (only queried account sends client ID)
    if (t.ask_client_id || t.ask_client_id_str || t.ask_order_version !== undefined) {
      if (!isNaN(askAcc) && askAcc > 0 && askAcc < 100_000_000_000) {
        clientOrderCounts.set(askAcc, (clientOrderCounts.get(askAcc) || 0) + 1);
      }
    }
    if (t.bid_client_id || t.bid_client_id_str || t.bid_order_version !== undefined) {
      if (!isNaN(bidAcc) && bidAcc > 0 && bidAcc < 100_000_000_000) {
        clientOrderCounts.set(bidAcc, (clientOrderCounts.get(bidAcc) || 0) + 1);
      }
    }
  }

  // Score candidate accounts
  const candidates: Array<{ acc: number; score: number; freq: number }> = [];

  for (const [acc, count] of appearanceCounts.entries()) {
    const freq = count / trades.length;
    const pnl = pnlCounts.get(acc) || 0;
    const clientOrders = clientOrderCounts.get(acc) || 0;

    // Reject transient counterparty accounts with low frequency (< 15% of trades) and no real PnL/client IDs
    if (trades.length >= 10 && freq < 0.15 && pnl === 0 && clientOrders === 0) {
      continue;
    }

    const score = count * 10 + pnl * 100 + clientOrders * 50;
    candidates.push({ acc, score, freq });
  }

  candidates.sort((a, b) => b.score - a.score);

  if (candidates.length === 0) return [];

  const top = candidates[0];
  // Include secondary accounts only if they represent a significant portion of trades (multi-account stitched file)
  const detected = candidates
    .filter((c) => c.score >= top.score * 0.35 && (c.freq >= 0.2 || c.score > 500))
    .map((c) => c.acc);

  return detected.length > 0 ? detected : [top.acc];
}

interface TradeSortKey {
  ts: number;
  micro: number;
  id: number;
}

const tradeSortKeyMap = new WeakMap<LighterTrade, TradeSortKey>();

function getTradeSortKey(t: LighterTrade): TradeSortKey {
  let key = tradeSortKeyMap.get(t);
  if (!key) {
    key = {
      ts: normalizeTimestampMs(t.timestamp),
      micro: t.transaction_time ?? 0,
      id: Number(t.trade_id_str || t.trade_id) || 0,
    };
    tradeSortKeyMap.set(t, key);
  }
  return key;
}

/**
 * Sorts trades chronologically descending (most recent first) with microsecond and trade_id tie-breakers.
 */
export function sortTradesChronologicalDesc(trades: LighterTrade[]): LighterTrade[] {
  if (trades.length <= 1) return trades;

  // Fast path: verify if already sorted descending in O(N)
  let isSorted = true;
  for (let i = 1; i < trades.length; i++) {
    const prevKey = getTradeSortKey(trades[i - 1]);
    const currKey = getTradeSortKey(trades[i]);

    if (prevKey.ts < currKey.ts) {
      isSorted = false;
      break;
    }
    if (prevKey.ts === currKey.ts) {
      if (prevKey.micro < currKey.micro) {
        isSorted = false;
        break;
      }
      if (prevKey.micro === currKey.micro && prevKey.id < currKey.id) {
        isSorted = false;
        break;
      }
    }
  }

  if (isSorted) return trades;

  // oxlint-disable-next-line unicorn/no-array-sort
  return trades.sort((a, b) => {
    const aKey = getTradeSortKey(a);
    const bKey = getTradeSortKey(b);
    if (aKey.ts !== bKey.ts) return bKey.ts - aKey.ts;
    if (aKey.micro !== bKey.micro) return bKey.micro - aKey.micro;
    return bKey.id - aKey.id;
  });
}

/**
 * Sorts parsed trade views chronologically descending (most recent first).
 */
export function sortParsedTradesChronologicalDesc(trades: ParsedTradeView[]): ParsedTradeView[] {
  if (trades.length <= 1) return trades;

  // Fast path: verify if already sorted descending in O(N)
  let isSorted = true;
  for (let i = 1; i < trades.length; i++) {
    const prev = trades[i - 1];
    const curr = trades[i];
    if (prev.timestampMs < curr.timestampMs) {
      isSorted = false;
      break;
    }
    if (prev.timestampMs === curr.timestampMs) {
      const prevMicro = prev.raw?.transaction_time ?? 0;
      const currMicro = curr.raw?.transaction_time ?? 0;
      if (prevMicro < currMicro) {
        isSorted = false;
        break;
      }
      if (prevMicro === currMicro) {
        const prevId = prev.tradeIdNum ?? (Number(prev.tradeId) || 0);
        const currId = curr.tradeIdNum ?? (Number(curr.tradeId) || 0);
        if (prevId < currId) {
          isSorted = false;
          break;
        }
      }
    }
  }

  if (isSorted) return trades;

  // oxlint-disable-next-line unicorn/no-array-sort
  return trades.sort((a, b) => {
    if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;

    const aMicro = a.raw?.transaction_time ?? 0;
    const bMicro = b.raw?.transaction_time ?? 0;
    if (aMicro !== bMicro) return bMicro - aMicro;

    const aId = a.tradeIdNum ?? (Number(a.tradeId) || 0);
    const bId = b.tradeIdNum ?? (Number(b.tradeId) || 0);
    return bId - aId;
  });
}

/**
 * Stitches multiple trade batches/files together:
 * - Deduplicates trades by trade_id
 * - Aggregates all detected user accounts
 * - Sorts chronologically descending
 */
export function stitchTradeBatches(batches: TradeBatchInput[]): StitchedTradesResult {
  const seenTradeKeys = new Set<string>();
  const mergedTrades: LighterTrade[] = [];
  const accountSet = new Set<number>();
  let detectedNetwork: CheckerNetwork | null = null;
  let l1Address: string | undefined = undefined;
  let totalRawTradesCount = 0;
  let duplicateTradesCount = 0;
  let totalFundingUsd = 0;
  let hasFunding = false;
  const fundingByMarketId = new Map<number, number>();
  const fundingBySymbol = new Map<string, number>();
  const fundingHistoryMap = new Map<string, PositionFundingRecord>();
  const withdrawalMap = new Map<string, WithdrawalRecord>();
  const fileNames: string[] = [];

  for (const batch of batches) {
    if (batch.fileName) {
      fileNames.push(batch.fileName);
    }
    if (!detectedNetwork && batch.network) {
      detectedNetwork = batch.network;
    }
    if (!l1Address && batch.l1Address) {
      l1Address = batch.l1Address;
    }
    if (batch.accountIndex != null && !isNaN(batch.accountIndex)) {
      accountSet.add(batch.accountIndex);
    }
    if (batch.accountIndices) {
      for (const acc of batch.accountIndices) {
        if (acc != null && !isNaN(acc)) accountSet.add(acc);
      }
    }
    if (batch.totalFundingUsd != null) {
      totalFundingUsd += batch.totalFundingUsd;
      hasFunding = true;
    }
    if (batch.fundingByMarketId) {
      for (const [mId, f] of batch.fundingByMarketId.entries()) {
        fundingByMarketId.set(mId, (fundingByMarketId.get(mId) || 0) + f);
      }
      hasFunding = true;
    }
    if (batch.fundingBySymbol) {
      for (const [sym, f] of batch.fundingBySymbol.entries()) {
        fundingBySymbol.set(sym, (fundingBySymbol.get(sym) || 0) + f);
      }
      hasFunding = true;
    }

    const bHist = (batch as any).funding_history;
    if (Array.isArray(bHist) && bHist.length > 0) {
      for (const f of bHist) {
        const key =
          f.funding_id != null ? `id_${f.funding_id}` : `${f.timestamp}_${f.market_id}_${f.change}`;
        if (!fundingHistoryMap.has(key)) {
          fundingHistoryMap.set(key, f);
        }
      }
    }

    const bWithdrawals = (batch as any).withdrawals;
    if (Array.isArray(bWithdrawals) && bWithdrawals.length > 0) {
      for (const w of bWithdrawals) {
        const key = w.id ? `id_${w.id}` : `${w.timestampMs}_${w.amount}_${w.asset_id}`;
        if (!withdrawalMap.has(key)) {
          withdrawalMap.set(key, w);
        }
      }
    }

    for (const t of batch.trades) {
      totalRawTradesCount++;
      const key =
        t.trade_id_str ||
        (t.trade_id != null ? String(t.trade_id) : "") ||
        `${t.block_height}_${t.transaction_time}_${t.market_id}_${t.size}`;

      if (seenTradeKeys.has(key)) {
        duplicateTradesCount++;
        continue;
      }
      seenTradeKeys.add(key);
      mergedTrades.push(t);
    }
  }

  // If no account was detected in metadata, detect from merged trades
  if (accountSet.size === 0 && mergedTrades.length > 0) {
    const detected = detectUserAccounts(mergedTrades);
    for (const acc of detected) {
      accountSet.add(acc);
    }
  }

  // Sort chronologically descending (newest first)
  sortTradesChronologicalDesc(mergedTrades);

  const accountIndices = Array.from(accountSet);
  const primaryAccountIndex = accountIndices.length > 0 ? accountIndices[0] : null;
  const fundingHistory =
    fundingHistoryMap.size > 0 ? Array.from(fundingHistoryMap.values()) : undefined;
  const mergedWithdrawals =
    withdrawalMap.size > 0
      ? Array.from(withdrawalMap.values()).toSorted((a, b) => b.timestampMs - a.timestampMs)
      : undefined;

  return {
    trades: mergedTrades,
    accountIndices,
    primaryAccountIndex,
    network: detectedNetwork,
    l1Address,
    totalRawTradesCount,
    duplicateTradesCount,
    fileCount: batches.length,
    fileNames,
    totalFundingUsd: hasFunding ? totalFundingUsd : undefined,
    fundingByMarketId: fundingByMarketId.size > 0 ? fundingByMarketId : undefined,
    fundingBySymbol: fundingBySymbol.size > 0 ? fundingBySymbol : undefined,
    funding_history: fundingHistory,
    hasFundingHistory: Boolean(fundingHistory && fundingHistory.length > 0),
    withdrawals: mergedWithdrawals,
    hasWithdrawals: Boolean(mergedWithdrawals && mergedWithdrawals.length > 0),
  };
}

/**
 * Parses a raw LighterTrade into a view representation.
 * Supports single account or multiple user accounts in a stitched dataset.
 */
export function parseTradeForView(
  trade: LighterTrade,
  queriedAccounts: AccountQuery,
  marketMap?: Map<number, string>,
): ParsedTradeView {
  const userAccounts = toAccountSet(queriedAccounts);

  const bidId = Number(trade.bid_account_id);
  const askId = Number(trade.ask_account_id);

  const isUserBid = userAccounts.has(bidId);
  const isUserAsk = userAccounts.has(askId);

  let side: "BUY" | "SELL" = "BUY";
  let role: "MAKER" | "TAKER" = "TAKER";
  let userAccountId: number | undefined = undefined;
  let realizedPnl = 0;

  if (isUserBid && !isUserAsk) {
    side = "BUY";
    role = !trade.is_maker_ask ? "MAKER" : "TAKER";
    userAccountId = bidId;
    if (trade.bid_account_pnl) realizedPnl = parseFloat(trade.bid_account_pnl) || 0;
  } else if (isUserAsk && !isUserBid) {
    side = "SELL";
    role = trade.is_maker_ask ? "MAKER" : "TAKER";
    userAccountId = askId;
    if (trade.ask_account_pnl) realizedPnl = parseFloat(trade.ask_account_pnl) || 0;
  } else if (isUserBid && isUserAsk) {
    // Self-trade between user's own accounts
    side = "BUY";
    role = "MAKER";
    userAccountId = bidId;
    const pnl1 = trade.bid_account_pnl ? parseFloat(trade.bid_account_pnl) || 0 : 0;
    const pnl2 = trade.ask_account_pnl ? parseFloat(trade.ask_account_pnl) || 0 : 0;
    realizedPnl = pnl1 + pnl2;
  } else {
    // Fallback: check PnL indicators
    if (
      trade.bid_account_pnl !== undefined &&
      trade.bid_account_pnl !== null &&
      trade.bid_account_pnl !== ""
    ) {
      side = "BUY";
      role = !trade.is_maker_ask ? "MAKER" : "TAKER";
      userAccountId = bidId;
      realizedPnl = parseFloat(trade.bid_account_pnl) || 0;
    } else if (
      trade.ask_account_pnl !== undefined &&
      trade.ask_account_pnl !== null &&
      trade.ask_account_pnl !== ""
    ) {
      side = "SELL";
      role = trade.is_maker_ask ? "MAKER" : "TAKER";
      userAccountId = askId;
      realizedPnl = parseFloat(trade.ask_account_pnl) || 0;
    } else {
      // Default: bid is user
      side = "BUY";
      role = !trade.is_maker_ask ? "MAKER" : "TAKER";
      userAccountId = bidId;
    }
  }

  const rawFee = role === "MAKER" ? trade.maker_fee : trade.taker_fee;
  const rawFeeValue = rawFee as unknown;
  const numericFee =
    rawFeeValue === null ||
    rawFeeValue === undefined ||
    (typeof rawFeeValue === "string" && rawFeeValue.trim() === "")
      ? NaN
      : Number(rawFeeValue);
  const feeKnown = trade.recoveredFeeUsd != null || Number.isFinite(numericFee);
  const usdValue = parseFloat(trade.usd_amount) || 0;
  const feeUsd = trade.recoveredFeeUsd ?? (feeKnown ? parseFeeUsd(numericFee, usdValue) : 0);

  const symbol = marketMap?.get(Number(trade.market_id)) || `#${trade.market_id}`;
  const timestampMs = normalizeTimestampMs(trade.timestamp);
  const timeFormatted = timestampMs ? formatTimestampUtc(timestampMs) : "--";

  const txHash = trade.tx_hash || "";
  const isZeroHash = !txHash || /^0x?0+$/.test(txHash) || txHash === "0";
  const txHashShort = isZeroHash
    ? "--"
    : txHash.length > 14
      ? `${txHash.slice(0, 6)}...${txHash.slice(-4)}`
      : txHash;

  const tradeId = trade.trade_id_str || String(trade.trade_id);
  const tradeIdNum = Number(trade.trade_id_str) || trade.trade_id || 0;
  const searchIndex = `${symbol} ${side} ${role} ${tradeId} ${txHash}`.toLowerCase();

  let fundingUsd: number | null = null;
  if (typeof trade.funding === "number") {
    fundingUsd = trade.funding;
  } else if (typeof trade.funding_fee === "number") {
    fundingUsd = trade.funding_fee;
  } else if (typeof (trade as any).fundingUsd === "number") {
    fundingUsd = (trade as any).fundingUsd;
  }

  return {
    raw: trade,
    fillsCount: trade.recoveredFills,
    tradeId,
    tradeIdNum,
    userAccountId,
    timeFormatted,
    timestampMs,
    marketSymbol: symbol,
    marketId: Number(trade.market_id),
    marketKind: trade.market_kind || "perps",
    type: trade.type || "trade",
    side,
    role,
    price: parseFloat(trade.price) || 0,
    size: parseFloat(trade.size) || 0,
    usdValue,
    realizedPnl,
    feeUsd,
    feeKnown,
    fundingUsd,
    txHash,
    txHashShort,
    searchIndex,
  };
}

function padZero(n: number): string {
  return n.toString().padStart(2, "0");
}

/**
 * Formats a timestamp into YYYY-MM-DD HH:MM:SS UTC.
 */
export function formatTimestampUtc(ms: number): string {
  if (!ms || isNaN(ms)) return "--";
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${padZero(d.getUTCMonth() + 1)}-${padZero(d.getUTCDate())} ${padZero(d.getUTCHours())}:${padZero(d.getUTCMinutes())}:${padZero(d.getUTCSeconds())}`;
}

/**
 * Triggers a file download of text content (e.g. CSV).
 */
export function downloadTextFile(
  content: string,
  filename: string,
  mimeType = "text/csv;charset=utf-8",
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
