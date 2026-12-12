# /// script
# requires-python = ">=3.12"
# dependencies = [
#     "sentence-transformers>=3.0",
#     "torch>=2.4",
#     "turbopuffer>=3.1.0",
# ]
# ///
"""Embed square words locally with bge-small and upload them to turbopuffer.

Usage:
    TURBOPUFFER_API_KEY=... uv run upload_tpuf.py [--limit N] [--dry-run]

Each row is one (w1, w2, i) triple from square_words.json.gz, embedded as the
text "w1 w2" with BAAI/bge-small-en-v1.5 (384 dims, normalized, cosine).
IDs are the triple's rank (0 = most relevant) and chunks are processed in
rank order, so rerunning resumes near the highest id already uploaded.

When querying, embed the query with the same model and prefix it with
QUERY_INSTRUCTION (bge's recommended prefix for short retrieval queries).
"""

import argparse
import gzip
import json
import os
import time
from concurrent.futures import Future, ThreadPoolExecutor

import torch
import turbopuffer
from sentence_transformers import SentenceTransformer

MODEL = "BAAI/bge-small-en-v1.5"
QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: "
CHUNK = 20_000  # rows per turbopuffer write
UPLOAD_WORKERS = 2  # writes in flight while the next chunk is embedded

SCHEMA = {
    # No full-text search: every field is one or two words, so glob filters
    # (e.g. filters=("text", "Glob", "*huss*")) cover matching.
    "text": {"type": "string", "filterable": True, "glob": True},
    "w1": {"type": "string", "filterable": True, "glob": True},
    "w2": {"type": "string", "filterable": True, "glob": True},
    "i": {"type": "uint"},
    "freq1": {"type": "uint"},
    "freq2": {"type": "uint"},
    "score": {"type": "uint"},
    "shortlist": {"type": "bool"},
    # Display order: shortlist first, then score (desc), then prefix length i (desc).
    "rank": {"type": "uint"},
}


def add_rank(cols: dict[str, list]) -> None:
    order = sorted(
        range(len(cols["id"])),
        key=lambda r: (not cols["shortlist"][r], -cols["score"][r], -cols["i"][r], cols["id"][r]),
    )
    cols["rank"] = [0] * len(order)
    for position, r in enumerate(order):
        cols["rank"][r] = position


def load_columns(limit: int | None) -> dict[str, list]:
    with open("freqs.json") as f:
        freqs = json.load(f)
    with open("square_words.json") as f:
        shortlist = {tuple(t) for t in json.load(f)}
    with gzip.open("square_words.json.gz", "rt", encoding="ascii") as f:
        triples = json.load(f)  # already sorted by relevance (freq1 + freq2)

    if limit is not None:
        triples = triples[:limit]

    cols: dict[str, list] = {k: [] for k in ["id", *SCHEMA]}
    for rank, (w1, w2, i) in enumerate(triples):
        f1, f2 = freqs[w1], freqs[w2]
        cols["id"].append(rank)
        cols["text"].append(f"{w1} {w2}")
        cols["w1"].append(w1)
        cols["w2"].append(w2)
        cols["i"].append(i)
        cols["freq1"].append(f1)
        cols["freq2"].append(f2)
        cols["score"].append(f1 + f2)
        cols["shortlist"].append((w1, w2, i) in shortlist)
    add_rank(cols)
    return cols


def resume_point(ns) -> int:
    try:
        res = ns.query(rank_by=("id", "desc"), limit=1)
    except turbopuffer.NotFoundError:
        return 0
    if not res.rows:
        return 0
    # Up to UPLOAD_WORKERS chunks may have been in flight when the last run
    # stopped and could have finished out of order, so back up past them.
    # Re-upserting rows with the same id is harmless.
    last = res.rows[0].id + 1
    return max(0, (last // CHUNK - UPLOAD_WORKERS) * CHUNK)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--namespace", default="square-words")
    parser.add_argument("--region", default=os.getenv("TURBOPUFFER_REGION", "gcp-northamerica-northeast2"))
    parser.add_argument("--limit", type=int, help="only upload the top N triples")
    parser.add_argument("--batch-size", type=int, default=512, help="model batch size")
    parser.add_argument("--reset", action="store_true", help="delete the namespace first")
    parser.add_argument("--dry-run", action="store_true", help="embed only, don't touch turbopuffer")
    parser.add_argument("--patch-rank", action="store_true", help="only recompute and patch `rank` on existing rows")
    args = parser.parse_args()

    if args.patch_rank:
        ns = turbopuffer.Turbopuffer(api_key=os.environ["TURBOPUFFER_API_KEY"], region=args.region).namespace(args.namespace)
        cols = load_columns(args.limit)
        n = len(cols["id"])
        for lo in range(0, n, 100_000):
            ns.write(
                patch_columns={"id": cols["id"][lo : lo + 100_000], "rank": cols["rank"][lo : lo + 100_000]},
                schema={"rank": SCHEMA["rank"]},
            )
            print(f"patched rank {min(lo + 100_000, n):,}/{n:,}", flush=True)
        return

    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    model = SentenceTransformer(MODEL, device=device)
    print(f"Loaded {MODEL} on {device}")

    ns = None
    start = 0
    if not args.dry_run:
        tpuf = turbopuffer.Turbopuffer(api_key=os.environ["TURBOPUFFER_API_KEY"], region=args.region)
        ns = tpuf.namespace(args.namespace)
        if args.reset:
            try:
                ns.delete_all()
                print(f"Deleted namespace {args.namespace}")
            except turbopuffer.NotFoundError:
                pass
        start = resume_point(ns)

    cols = load_columns(args.limit)
    n = len(cols["id"])
    print(f"{n:,} rows total, starting at {start:,}")

    def upload(batch: dict[str, list]) -> None:
        ns.write(upsert_columns=batch, distance_metric="cosine_distance", schema=SCHEMA)

    t = time.time()
    pending: list[Future] = []
    with ThreadPoolExecutor(max_workers=UPLOAD_WORKERS) as pool:
        for lo in range(start, n, CHUNK):
            hi = min(lo + CHUNK, n)
            batch = {k: v[lo:hi] for k, v in cols.items()}
            vectors = model.encode(
                batch["text"],
                batch_size=args.batch_size,
                normalize_embeddings=True,
                convert_to_numpy=True,
            )
            batch["vector"] = vectors.tolist()

            if ns is not None:
                # Bound memory: wait for the oldest write before queueing more.
                while len(pending) >= UPLOAD_WORKERS:
                    pending.pop(0).result()
                pending.append(pool.submit(upload, batch))

            done = hi - start
            rate = done / (time.time() - t)
            print(f"{hi:,}/{n:,}  ({rate:,.0f} rows/s, ETA {(n - hi) / rate / 60:.1f} min)", flush=True)

        for f in pending:
            f.result()

    print(f"Done in {(time.time() - t) / 60:.1f} min")


if __name__ == "__main__":
    main()
