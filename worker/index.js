// Square Words API. Static files (index.html, logo.svg) are served by Workers
// static assets; this handles /session (Turnstile -> session cookie) and
// /search, which queries turbopuffer. See protect.js for the abuse protection.
//
// POST /search  { terms?, min_i?, vector?, cursor? }
//   terms:  quoted parts of the query; each must appear in "w1 w2" exactly
//           (a `*term*` glob on `text`). All terms must match.
//   min_i:  minimum prefix length (split point i).
//   vector: 384-dim bge-small-en-v1.5 embedding of the unquoted rest of the
//           query (computed in the browser). Returns the VECTOR_LIMIT nearest
//           matching pairs, closest first. One page, no cursor.
//   no vector: every matching pair, sorted by `rank`, paged with a
//           `rank > cursor` filter (no depth limit, unlike `offset`).
//   cursor: the `next` value from the previous response; omit for page 1.
//
// `rank` is the display order precomputed at upload time: shortlist first,
// then popularity score (desc), then prefix length i (desc).
//
// Response: { rows, next, count?, tpuf_ms }. Rows are { id, w1, w2, i, dist? };
// `dist` is the cosine distance to the query (vector search only). `next` is
// null on the last page. `count` (total matches) is only on the first page of
// a non-vector search. `tpuf_ms` is turbopuffer's performance.server_total_ms,
// the slower of the two when page and count queries run in parallel.

import { HttpError, checkRequest, createSession, rateLimit, readJson, requireSession } from "./protect.js";
import { spendBudget } from "./budget.js";

export { QueryBudget } from "./budget.js";

const DIMS = 384;
const PAGE_SIZE = 200;
const VECTOR_LIMIT = 100;
const MAX_TERMS = 5;
const ATTRS = ["w1", "w2", "i", "rank"];

class BadRequest extends Error {}

// Glob metacharacters in a term are matched literally.
const escapeGlob = (s) => s.replace(/[*?[\]\\]/g, (c) => `[${c}]`);

function buildFilters(terms, minI) {
  const conds = [];
  if (terms != null) {
    if (!Array.isArray(terms) || terms.length > MAX_TERMS) throw new BadRequest("bad terms");
    for (const t of terms) {
      if (typeof t !== "string" || t.length === 0 || t.length > 64) throw new BadRequest("bad term");
      conds.push(["text", "Glob", `*${escapeGlob(t.toLowerCase())}*`]);
    }
  }
  if (minI != null) {
    if (!Number.isInteger(minI) || minI < 0 || minI > 1000) throw new BadRequest("bad min_i");
    conds.push(["i", "Gte", minI]);
  }
  return conds;
}

const and = (conds) => (conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : ["And", conds]);

async function tpuf(env, body) {
  const res = await fetch(`https://${env.TURBOPUFFER_HOST}/v2/namespaces/${env.NAMESPACE}/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.TURBOPUFFER_API_KEY}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`turbopuffer ${res.status}: ${await res.text()}`);
  return res.json();
}

const serverMs = (res) => res.performance?.server_total_ms ?? 0;

const toRow = (r) => ({ id: r.id, w1: r.w1, w2: r.w2, i: r.i, ...(r.$dist != null && { dist: r.$dist }) });

async function vectorSearch(env, vector, conds) {
  if (!Array.isArray(vector) || vector.length !== DIMS || !vector.every(Number.isFinite)) {
    throw new BadRequest(`vector must be ${DIMS} numbers`);
  }
  const res = await tpuf(env, {
    rank_by: ["vector", "ANN", vector],
    limit: VECTOR_LIMIT,
    filters: and(conds),
    include_attributes: ATTRS,
  });
  // turbopuffer returns ANN results closest first.
  return { rows: res.rows.map(toRow), next: null, tpuf_ms: serverMs(res) };
}

async function rankSearch(env, conds, cursor) {
  if (cursor != null && !Number.isInteger(cursor)) throw new BadRequest("bad cursor");

  const pageConds = cursor != null ? [...conds, ["rank", "Gt", cursor]] : conds;
  const [page, count] = await Promise.all([
    tpuf(env, { rank_by: ["rank", "asc"], limit: PAGE_SIZE, filters: and(pageConds), include_attributes: ATTRS }),
    cursor == null ? tpuf(env, { aggregate_by: { count: ["Count"] }, filters: and(conds) }) : null,
  ]);
  return {
    rows: page.rows.map(toRow),
    next: page.rows.length === PAGE_SIZE ? page.rows[page.rows.length - 1].rank : null,
    count: count?.aggregations.count,
    tpuf_ms: Math.max(serverMs(page), count ? serverMs(count) : 0),
  };
}

async function search(env, { terms, min_i, vector, cursor } = {}) {
  const conds = buildFilters(terms, min_i);
  // Turbopuffer queries this request will run: a first relevance page also runs a count.
  await spendBudget(env, vector == null && cursor == null ? 2 : 1);
  return vector != null ? vectorSearch(env, vector, conds) : rankSearch(env, conds, cursor);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/session") {
        checkRequest(request);
        await rateLimit(env.SESSION_LIMITER, request);
        return await createSession(request, env);
      }
      if (pathname === "/search") {
        checkRequest(request);
        await rateLimit(env.SEARCH_LIMITER, request);
        await requireSession(request, env);
        return Response.json(await search(env, (await readJson(request)) ?? {}));
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
      if (e instanceof BadRequest) return Response.json({ error: e.message }, { status: 400 });
      console.error(e);
      return Response.json({ error: "search failed" }, { status: 500 });
    }
  },
};
