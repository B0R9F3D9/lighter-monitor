export type CheckerNetwork = "rh" | "mainnet";

export interface LighterTokenInfo {
  rawToken: string;
  accountIndex: number;
  network: CheckerNetwork;
  expiryMs?: number;
  scope?: string;
  keyIndex?: number;
}

export interface AccountSyncState {
  latestTradeId?: number;
  latestTradeTs?: number; // Normalized in milliseconds
  latestFundingTs?: number; // Normalized in milliseconds
  latestWithdrawId?: string;
  latestWithdrawTs?: number; // Normalized in milliseconds
  hasFullHistory: boolean;
  /** True when the initial/full sync hit a paging/row cap. */
  isFullHistoryPartial?: boolean;
  /** True when the latest delta sync was cut by a cap/network error. */
  isDeltaPartial?: boolean;
  /** Derived UI flag: isFullHistoryPartial || isDeltaPartial. */
  isHistoryPartial?: boolean;
  /** Data-format version; older caches need a Full Resync. */
  syncSchemaVersion?: number;
}

export interface AccountMetaRecord {
  accountKey: string; // e.g. "rh:31704" or "mainnet:749329"
  network: CheckerNetwork;
  accountIndex: number;
  authToken: string;
  positions?: any[];
  fundingSummary?: {
    totalFundingUsd: number;
    byMarketUsd: Record<string, number>;
  };
  lastSyncedAt?: number;
  totalTradesCount?: number;
  syncState?: AccountSyncState;
}

export interface LighterTrade {
  /** Missing part of an order reconstructed in memory, never used for pagination. */
  recoveredFills?: number;
  recoveredFeeUsd?: number;
  trade_id: number;
  trade_id_str: string;
  tx_hash: string;
  type: string; // "trade" | "liquidation" | "deleverage" | "market-settlement"
  market_id: number;
  market_kind?: string; // "perps" | "spot"
  size: string;
  price: string;
  usd_amount: string;
  ask_id: number | string;
  ask_id_str?: string;
  bid_id: number | string;
  bid_id_str?: string;
  ask_client_id?: number | string;
  ask_client_id_str?: string;
  bid_client_id?: number | string;
  bid_client_id_str?: string;
  ask_account_id: number;
  bid_account_id: number;
  is_maker_ask: boolean;
  block_height: number;
  timestamp: number; // Unix timestamp in ms or sec
  taker_fee?: number | null;
  maker_fee?: number | null;
  transaction_time?: number; // Microseconds
  ask_account_pnl?: string;
  bid_account_pnl?: string;
  taker_position_size_before?: string;
  taker_entry_quote_before?: string;
  taker_initial_margin_fraction_before?: number;
  taker_position_sign_changed?: boolean;
  maker_position_size_before?: string;
  maker_entry_quote_before?: string;
  maker_position_sign_changed?: boolean;
  taker_allocated_margin_usdc_before?: number;
  ask_order_version?: number;
  bid_order_version?: number;
  funding?: number;
  funding_fee?: number;
  total_funding_paid_out?: number | string;
}

export interface DbTradeRecord extends LighterTrade {
  uid: string; // "${accountKey}:${String(timestampMs).padStart(15, '0')}:${String(trade_id).padStart(12, '0')}"
  accountKey: string;
  timestampMs: number;
}

export type AccountQuery = number | number[] | Set<number>;

export interface PositionFundingRecord {
  timestamp: number;
  market_id: number;
  funding_id?: number;
  change: string | number;
  rate?: string | number;
  position_size?: string | number;
  position_side?: "long" | "short" | string;
  discount?: string | number;
}

export interface DbFundingRecord extends PositionFundingRecord {
  uid: string; // "${accountKey}:${String(timestampMs).padStart(15, '0')}:${market_id}"
  accountKey: string;
  timestampMs: number;
}

export interface WithdrawalRecord {
  id: string;
  amount: string | number;
  amountUsd?: number;
  timestamp: number;
  timestampMs: number;
  status: string; // "completed" | "pending" | "claimable" | "failed" | "refunded"
  type: string; // "fast" | "secure"
  l1_tx_hash?: string;
  asset_id: number;
  symbol?: string;
  fee?: string | number;
  feeUsd?: number;
}

export interface DbWithdrawalRecord extends WithdrawalRecord {
  uid: string; // "${accountKey}:${String(timestampMs).padStart(15, '0')}:${id}"
  accountKey: string;
}

export interface SyncProgressInfo {
  network: CheckerNetwork;
  accountIndex: number;
  phase: "init" | "trades" | "funding" | "withdrawals" | "saving" | "done" | "error";
  page: number;
  count: number;
  message: string;
  progressPercent?: number;
}

export interface SyncResult {
  network: CheckerNetwork;
  accountIndex: number;
  accountKey: string;
  newTrades: LighterTrade[];
  newFunding: PositionFundingRecord[];
  newWithdrawals: WithdrawalRecord[];
  isFullSync: boolean;
  isHistoryPartial?: boolean;
  totalTradesInDb?: number;
  durationMs: number;
}

export interface ParsedTradeView {
  raw: LighterTrade;
  tradeId: string;
  userAccountId?: number;
  timeFormatted: string;
  timestampMs: number;
  marketSymbol: string;
  marketId: number;
  marketKind: string;
  type: string;
  side: "BUY" | "SELL";
  role: "MAKER" | "TAKER";
  price: number;
  size: number;
  usdValue: number;
  realizedPnl: number;
  feeUsd: number;
  /** False when the API omitted the relevant maker/taker fee field. */
  feeKnown?: boolean;
  fundingUsd?: number | null;
  isClose?: boolean;
  txHash: string;
  txHashShort: string;
  fillsCount?: number;
  tradeIdNum?: number;
  searchIndex?: string;
}

export interface HedgePair {
  id: string;
  marketSymbol: string;
  marketKind?: string;
  matchedSize: number;

  // RH Leg
  rhTradeId: string;
  rhUserAccountId?: number;
  rhSide: "BUY" | "SELL";
  rhPrice: number;
  rhSize: number;
  rhFeeUsd: number;
  rhFeeKnown?: boolean;
  rhRealizedPnlUsd?: number;
  rhFundingUsd?: number | null;
  rhTimestampMs: number;
  rhTimeFormatted: string;
  rhTxHash: string;
  rhRole: "MAKER" | "TAKER";
  rhFillsCount?: number;

  // Core Leg
  coreTradeId: string;
  coreUserAccountId?: number;
  coreSide: "BUY" | "SELL";
  corePrice: number;
  coreSize: number;
  coreFeeUsd: number;
  coreFeeKnown?: boolean;
  coreRealizedPnlUsd?: number;
  coreFundingUsd?: number | null;
  coreTimestampMs: number;
  coreTimeFormatted: string;
  coreTxHash: string;
  coreRole: "MAKER" | "TAKER";
  coreFillsCount?: number;

  // Comparison & PnL
  buyPrice: number;
  sellPrice: number;
  priceDelta: number; // sellPrice - buyPrice
  pricePnlUsd: number; // (sellPrice - buyPrice) * matchedSize
  totalFeesUsd: number; // rhFeeUsd + coreFeeUsd
  feesKnown?: boolean;
  totalFundingUsd?: number | null; // rhFundingUsd + coreFundingUsd
  netPnlUsd: number; // realized PnL of both legs + funding - totalFeesUsd
  notionalUsd: number; // matchedSize * ((rhPrice + corePrice) / 2)
  pnlBps: number; // (netPnlUsd / notionalUsd) * 10000
  timeDeltaSec: number; // (coreTimestampMs - rhTimestampMs) / 1000
  status: "HEDGED" | "PARTIAL";
  searchIndex?: string;
}

export interface UnhedgedTrade {
  id?: string;
  tradeId: string;
  userAccountId?: number;
  network: "RH" | "CORE";
  marketSymbol: string;
  marketKind?: string;
  side: "BUY" | "SELL";
  role: "MAKER" | "TAKER";
  unhedgedSize: number;
  originalSize: number;
  price: number;
  usdValue: number;
  feeUsd: number;
  feeKnown?: boolean;
  fundingUsd?: number | null;
  realizedPnlUsd?: number; // Realized PnL of the unhedged portion (from exchange trade PnL)
  timestampMs: number;
  timeFormatted: string;
  txHash: string;
  fillsCount?: number;
  searchIndex?: string;
}

export interface SelectedHedgeMetrics {
  selectedCount: number;
  pairsCount: number;
  unhedgedCount: number;
  totalVolumeUsd: number;
  totalNetPnlUsd: number;
  totalPricePnlUsd: number;
  unhedgedRealizedPnlUsd?: number;
  totalFeesUsd: number;
  hasUnknownFees?: boolean;
  totalFundingUsd?: number | null;
  avgPnlBps: number;
  totalMatchedSize: number;
  weightedPriceDelta: number;
  weightedPriceDeltaBps: number;
  weightedBuyPrice: number;
  weightedSellPrice: number;
  isSingleMarket: boolean;
  marketSymbol?: string;
}

export interface HedgeSummaryMetrics {
  totalPairs: number;
  totalHedgedVolumeUsd: number;
  totalNetPnlUsd: number;
  totalPricePnlUsd: number;
  unhedgedRealizedPnlUsd?: number;
  rhUnhedgedRealizedPnlUsd?: number;
  coreUnhedgedRealizedPnlUsd?: number;
  totalFeesUsd: number;
  hasUnknownFees?: boolean;
  totalFundingUsd?: number | null;
  rhTotalFundingUsd?: number | null;
  coreTotalFundingUsd?: number | null;
  totalWithdrawalsUsd?: number;
  rhTotalWithdrawalsUsd?: number;
  coreTotalWithdrawalsUsd?: number;
  totalWithdrawalFeesUsd?: number;
  rhTotalWithdrawalFeesUsd?: number;
  coreTotalWithdrawalFeesUsd?: number;
  withdrawalsCount?: number;
  rhWithdrawalsCount?: number;
  coreWithdrawalsCount?: number;
  avgPnlBps: number;
  bestPairPnlUsd: number;
  worstPairPnlUsd: number;
  totalUnhedgedTrades: number;
  unhedgedVolumeUsd: number;
  unhedgedCoreVolumeUsd?: number;
  unhedgedRhCount: number;
  unhedgedCoreCount: number;
  rhAccountIndex: number | null;
  coreAccountIndex: number | null;
  rhAccountIndices?: number[];
  coreAccountIndices?: number[];
  rhTotalTrades: number;
  coreTotalTrades: number;
  firstTradeTime: number | null;
  lastTradeTime: number | null;
  totalAvgOiUsd?: number;
  rhAvgOiUsd?: number;
  coreAvgOiUsd?: number;
}

export interface AccountAverageOiResult {
  avgOiUsd: number;
  currentOpenOiUsd: number;
  holdingDurationMs: number;
  periodDurationMs: number;
  projectedFullPeriodAvgOiUsd?: number;
}

export interface AccountDailyStat {
  dateFormatted: string; // YYYY-MM-DD
  dayOfWeek: string; // Mon, Tue, Wed, etc.
  shortDate: string; // DD/MM
  timestampMs: number; // UTC midnight
  tradesCount: number;
  totalVolumeUsd: number;
  avgHoldingDurationMs: number;
  realizedPnlUsd: number;
  totalFeesUsd: number;
}

export interface HedgeMatchingResult {
  pairs: HedgePair[];
  unhedged: UnhedgedTrade[];
  metrics: HedgeSummaryMetrics;
}

export interface IndividualAccountMetrics {
  accountIndex: number | null;
  accountIndices?: number[];
  network: "RH" | "CORE";
  tradesCount: number;
  totalVolumeUsd: number;
  realizedPnlUsd: number;
  totalFeesUsd: number;
  totalFundingUsd?: number | null;
  totalWithdrawalsUsd?: number;
  totalWithdrawalFeesUsd?: number;
  withdrawalsCount?: number;
  unhedgedCount: number;
  avgOiUsd?: number;
  avgOiDetails?: AccountAverageOiResult;
  dailyStats?: AccountDailyStat[];
}

export interface MarketSummaryStat {
  marketSymbol: string;
  volumeUsd: number;
  slippagePnlUsd?: number;
  unhedgedPnlUsd?: number;
  fundingPnlUsd?: number;
  feeUsd?: number;
  netPnlUsd?: number;
  transactionsCount?: number;
  avgVolumeSizeUsd?: number;
  avgHoldingDurationMs?: number;
  pairsCount?: number;
  unhedgedCount?: number;
  totalTokenSize?: number;
  avgTokenSize?: number;
  realizedPnlUsd?: number;
}

export type MarketSummarySortColumn =
  | "marketSymbol"
  | "volumeUsd"
  | "slippagePnlUsd"
  | "fundingPnlUsd"
  | "feeUsd"
  | "netPnlUsd"
  | "transactionsCount"
  | "avgVolumeSizeUsd"
  | "avgHoldingDurationMs"
  | "totalTokenSize"
  | "realizedPnlUsd";

export type HedgeTradesSortColumn =
  | "time"
  | "marketSymbol"
  | "rhSide"
  | "coreSide"
  | "size"
  | "priceDelta"
  | "fees"
  | "funding"
  | "netPnl"
  | "timeDelta"
  | "status";

export type WeeklyPointsSortColumn =
  | "weekNumber"
  | "dateRange"
  | "points"
  | "volume"
  | "avgOi"
  | "netPnl"
  | "costPerPoint";
