import type { L3Bucket } from "./l3";

interface RhTierL3Meta {
  knownAccounts: number;
  totalAccounts: number;
  lastTradesAt: number;
}

export interface RhTierL3Response {
  market_id: number;
  as_of: number;
  stale: boolean;
  asks: L3Bucket[];
  bids: L3Bucket[];
  meta: RhTierL3Meta;
}
