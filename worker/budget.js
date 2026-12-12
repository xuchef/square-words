// Global daily cap on turbopuffer queries, so traffic spread over many IPs or
// sessions can't run up the bill. One Durable Object instance holds an exact
// counter per UTC day (per-IP rate limits can't bound the total).
//
// Rough cost: turbopuffer bills each query as a scan of the whole namespace
// (~2.4 GB), about $3 per million queries, so the budget caps spend at about
// DAILY_QUERY_BUDGET * $3 / 1M per day.

import { DurableObject } from "cloudflare:workers";
import { HttpError } from "./protect.js";

export class QueryBudget extends DurableObject {
  // Adds n to today's count; returns false (and doesn't count) if that would exceed limit.
  async take(n, limit) {
    const day = new Date().toISOString().slice(0, 10);
    const used = (await this.ctx.storage.get(day)) ?? 0;
    if (used + n > limit) return false;
    await this.ctx.storage.put(day, used + n);
    return true;
  }
}

export async function spendBudget(env, queries) {
  const budget = env.QUERY_BUDGET.get(env.QUERY_BUDGET.idFromName("global"));
  if (!(await budget.take(queries, Number(env.DAILY_QUERY_BUDGET)))) {
    throw new HttpError(503, "daily search limit reached, try again tomorrow");
  }
}
