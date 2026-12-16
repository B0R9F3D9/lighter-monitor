import { getStaticMarketMap, normalizeTimestampMs, processTradesFundingHistory } from "./api";
import type { CheckerNetwork, ParsedTradeView, PositionFundingRecord } from "./types";

type Period = { startTimestampMs?: number | null; endTimestampMs?: number | null } | null;
const inPeriod = (ts: number, period?: Period) =>
  ts >= (period?.startTimestampMs ?? -Infinity) && ts < (period?.endTimestampMs ?? Infinity);

interface CashFlows {
  realized: number;
  fees: number;
  funding: number | null;
}

function emptyFlows(): CashFlows {
  return { realized: 0, fees: 0, funding: null };
}

export function netPnl(flows: CashFlows) {
  return flows.realized + (flows.funding ?? 0) - flows.fees;
}

// Each leg and settlement has its own accounting timestamp. Never derive
// a calendar period's result from a matched row or an order's VWAP.
export function accountPnl(
  network: CheckerNetwork,
  trades: ParsedTradeView[],
  funding?: PositionFundingRecord[],
  period?: Period,
) {
  const symbols = getStaticMarketMap(network);
  const markets = new Map<string, CashFlows>();
  const total = emptyFlows();
  function market(symbol: string) {
    const key = symbol.toUpperCase();
    let flows = markets.get(key);
    if (!flows) {
      flows = emptyFlows();
      markets.set(key, flows);
    }
    return flows;
  }
  function addFunding(m: CashFlows, amount: number) {
    m.funding = (m.funding ?? 0) + amount;
    total.funding = (total.funding ?? 0) + amount;
  }
  for (const t of trades) {
    if (t.marketSymbol) symbols.set(t.marketId, t.marketSymbol);
    if (!inPeriod(t.timestampMs, period)) continue;
    const m = market(t.marketSymbol || `#${t.marketId}`);
    m.realized += t.realizedPnl ?? 0;
    total.realized += t.realizedPnl ?? 0;
    m.fees += t.feeUsd ?? 0;
    total.fees += t.feeUsd ?? 0;
    if (!funding?.length && t.fundingUsd != null) addFunding(m, t.fundingUsd);
  }
  for (const f of funding ?? []) {
    if (!inPeriod(normalizeTimestampMs(f.timestamp), period)) continue;
    addFunding(market(symbols.get(f.market_id) ?? `#${f.market_id}`), Number(f.change) || 0);
  }
  return { total, markets };
}

export function tradingPnl(
  rh: ParsedTradeView[],
  core: ParsedTradeView[],
  rhFunding?: PositionFundingRecord[],
  coreFunding?: PositionFundingRecord[],
  period?: Period,
) {
  const left = accountPnl("rh", rh, rhFunding, period);
  const right = accountPnl("mainnet", core, coreFunding, period);
  const markets = new Map<string, CashFlows>();
  for (const [sym, flows] of [...left.markets, ...right.markets]) {
    const m = markets.get(sym) ?? emptyFlows();
    m.realized += flows.realized;
    m.fees += flows.fees;
    if (flows.funding != null) m.funding = (m.funding ?? 0) + flows.funding;
    markets.set(sym, m);
  }
  const rhTotalFundingUsd = left.total.funding;
  const coreTotalFundingUsd = right.total.funding;
  return {
    markets,
    rhTotalFundingUsd,
    coreTotalFundingUsd,
    totalFundingUsd:
      rhTotalFundingUsd == null && coreTotalFundingUsd == null
        ? null
        : (rhTotalFundingUsd ?? 0) + (coreTotalFundingUsd ?? 0),
    totalFeesUsd: left.total.fees + right.total.fees,
    totalNetPnlUsd: netPnl(left.total) + netPnl(right.total),
  };
}

// Allocate only in-period settlements to the display rows. Accrued funding
// on an open position stays on the last visible fill for that market.
// A market without fills still participates in accountPnl.
export function periodTrades(
  trades: ParsedTradeView[],
  funding: PositionFundingRecord[],
  period: Period,
) {
  const rows = trades.filter((t) => inPeriod(t.timestampMs, period));
  if (!funding.length) return rows;
  const events = funding.filter((f) => inPeriod(normalizeTimestampMs(f.timestamp), period));
  // Row attribution mutates the copies, never the canonical account history.
  const result: ParsedTradeView[] = [];
  for (const t of rows) result.push({ ...t, fundingUsd: null });
  const perp = result.filter((t) => t.marketKind !== "spot");
  processTradesFundingHistory(perp, events);
  const remaining = new Map<number, number>();
  for (const f of events)
    remaining.set(f.market_id, (remaining.get(f.market_id) ?? 0) + (Number(f.change) || 0));
  const latest = new Map<number, ParsedTradeView>();
  for (const t of perp) {
    if (t.timestampMs > (latest.get(t.marketId)?.timestampMs ?? -Infinity))
      latest.set(t.marketId, t);
    if (t.fundingUsd != null)
      remaining.set(t.marketId, (remaining.get(t.marketId) ?? 0) - t.fundingUsd);
  }
  for (const [id, value] of remaining) {
    const last = latest.get(id);
    if (last && Math.abs(value) > 1e-9) last.fundingUsd = (last.fundingUsd ?? 0) + value;
  }
  return result;
}
