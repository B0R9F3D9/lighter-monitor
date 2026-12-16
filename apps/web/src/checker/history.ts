import { normalizeTimestampMs, parseFeeUsd } from "./api";
import type { LighterTrade } from "./types";

/** One /aggregatedTrades row is scoped to an order, trade type and maker/taker role. */
export interface OrderHistory {
  account_index: number;
  market_id: number;
  market_kind: string;
  type: string;
  order_id: string;
  is_ask: boolean;
  role: "maker" | "taker";
  first_trade_id: string;
  last_trade_id: string;
  first_timestamp: number;
  last_timestamp: number;
  fill_count: number;
  size: string;
  usd_amount: string;
  pnl?: string | null;
  fee: string;
}

export function orderHistoryKey(order: OrderHistory): string {
  return [
    order.market_id,
    order.order_id,
    order.is_ask,
    order.role,
    order.type,
    order.first_trade_id,
  ].join(":");
}

export function validateOrder(order: OrderHistory, accountIndex: number): void {
  if (
    Number(order.account_index) !== accountIndex ||
    !Number.isInteger(order.market_id) ||
    typeof order.is_ask !== "boolean" ||
    !["maker", "taker"].includes(order.role) ||
    !order.type ||
    !/^\d+$/.test(order.order_id) ||
    !/^\d+$/.test(order.first_trade_id) ||
    !/^\d+$/.test(order.last_trade_id) ||
    !Number.isInteger(order.fill_count) ||
    order.fill_count <= 0 ||
    !(order.first_timestamp > 0) ||
    !(order.last_timestamp >= order.first_timestamp) ||
    !Number.isFinite(Number(order.size)) ||
    Number(order.size) <= 0 ||
    !Number.isFinite(Number(order.usd_amount)) ||
    Number(order.usd_amount) <= 0 ||
    order.fee == null ||
    !Number.isFinite(Number(order.fee)) ||
    !Number.isFinite(Number(order.pnl ?? 0))
  ) {
    throw new Error("Invalid aggregated trade");
  }
}

/**
 * Keep raw fills intact, including partial orders at either end of a cached range.
 * Materialize only the missing quantity and cash flows. A summary is never a
 * cursor or an individual exchange fill. Its fee is already denominated in USD.
 */
export function mergeTradeHistory(
  raw: LighterTrade[],
  orders: OrderHistory[],
  accountIndex: number,
) {
  const requiredOrders: OrderHistory[] = [];
  if (!orders.length)
    return { trades: raw, fillCount: raw.length, complete: raw.length === 0, requiredOrders };
  const trades = raw.slice();
  const byOrder = new Map<string, LighterTrade[]>();
  const byId = new Map<string, LighterTrade>();
  for (const t of raw) {
    const ask = t.ask_account_id === accountIndex;
    const id = ask ? t.ask_id_str || t.ask_id : t.bid_id_str || t.bid_id;
    const role = t.is_maker_ask === ask ? "maker" : "taker";
    const key = [t.market_id, id, ask, role, t.type].join(":");
    const list = byOrder.get(key) ?? [];
    list.push(t);
    byOrder.set(key, list);
    byId.set(t.trade_id_str || String(t.trade_id), t);
  }

  const covered = new Set<LighterTrade>();
  let complete = true;
  let fillCount = raw.length;
  for (const o of orders) {
    const key = [o.market_id, o.order_id, o.is_ask, o.role, o.type].join(":");
    const first = normalizeTimestampMs(o.first_timestamp);
    const last = normalizeTimestampMs(o.last_timestamp);
    const fills = (byOrder.get(key) ?? []).filter(
      (t) => t.timestamp >= first && t.timestamp <= last,
    );
    // Older cached records may lack the exact order identifier.
    for (const id of [o.first_trade_id, o.last_trade_id]) {
      const t = byId.get(String(id));
      if (t && !fills.includes(t)) fills.push(t);
    }
    if (fills.some((t) => covered.has(t)) || fills.length > o.fill_count) {
      complete = false;
      continue;
    }
    for (const t of fills) covered.add(t);
    const missing = o.fill_count - fills.length;
    if (!missing) continue;

    let size = Number(o.size);
    let value = Number(o.usd_amount);
    let pnl = Number(o.pnl ?? 0);
    let fee = Number(o.fee);
    for (const t of fills) {
      size -= Number(t.size);
      value -= Number(t.usd_amount);
      pnl -= Number((o.is_ask ? t.ask_account_pnl : t.bid_account_pnl) ?? 0);
      fee -= parseFeeUsd(o.role === "maker" ? t.maker_fee : t.taker_fee, Number(t.usd_amount));
    }
    if (!(size > 0 && value > 0)) {
      complete = false;
      continue;
    }
    // If the start is cached but the tail is missing, use the last known fill time.
    const timestamp = byId.has(String(o.first_trade_id)) ? last : first;
    const id = timestamp === first ? o.first_trade_id : o.last_trade_id;
    trades.push({
      trade_id: Number(id),
      trade_id_str: "order:" + o.first_trade_id + ".." + o.last_trade_id,
      recoveredFills: missing,
      recoveredFeeUsd: fee,
      market_id: o.market_id,
      market_kind: o.market_kind,
      type: o.type,
      timestamp,
      size: String(size),
      price: String(value / size),
      usd_amount: String(value),
      is_maker_ask: (o.role === "maker") === o.is_ask,
      ask_account_id: o.is_ask ? accountIndex : -1,
      bid_account_id: o.is_ask ? -1 : accountIndex,
      ask_id: o.is_ask ? o.order_id : 0,
      bid_id: o.is_ask ? 0 : o.order_id,
      ask_account_pnl: o.is_ask ? String(pnl) : undefined,
      bid_account_pnl: o.is_ask ? undefined : String(pnl),
      tx_hash: "",
      block_height: 0,
    });
    requiredOrders.push(o);
    fillCount += missing;
  }
  return { trades, fillCount, requiredOrders, complete: complete && covered.size === raw.length };
}
