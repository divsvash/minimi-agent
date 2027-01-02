"""Concurrent ingest+retrieval workload against a running Minimi API.

Usage: python eval/loadWorkload.py --count 240 --offset 0 --out result.json
Env: LOAD_BASE (default http://localhost:3101), LOAD_TOKEN.
Episodes are deterministic templated texts (messageId load-<i>), so re-runs
are idempotent re-deliveries unless the offset is advanced.
"""
import argparse, json, statistics, threading, time, urllib.request, urllib.error

parser = argparse.ArgumentParser()
parser.add_argument("--count", type=int, default=240)
parser.add_argument("--offset", type=int, default=0)
parser.add_argument("--workers", type=int, default=8)
parser.add_argument("--readers", type=int, default=2)
parser.add_argument("--base", default="http://localhost:3101")
parser.add_argument("--token", default="load-api-token")
parser.add_argument("--out", default="")
args = parser.parse_args()

PRODUCTS = ["Acme CRM", "Nimbus Analytics", "Vertex DB", "Helios Billing", "Quantia", "Northwind Traders", "Solstice HR", "Beacon Security"]
TOPICS = [
    "{p} Team plan costs {price} dollars per user per month.",
    "We decided to go with {p} for the sales team.",
    "{p} supports SSO SAML single sign-on and audit log export.",
    "The {p} onboarding flow requires manager approval for new seats.",
    "We compared {p} against two alternatives this week.",
    "{p} release notes mention faster reporting and offline mode.",
    "Support told us {p} is hosted in Ireland now.",
    "We should not renew {p} until pricing is clarified.",
]

def text_for(i: int) -> str:
    p = PRODUCTS[i % len(PRODUCTS)]
    t = TOPICS[(i // len(PRODUCTS)) % len(TOPICS)]
    return t.format(p=p, price=19 + (i * 7) % 180)

def call(method, path, body=None, token=True, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(args.base + path, data=data, method=method)
    if data: req.add_header("content-type", "application/json")
    if token: req.add_header("authorization", f"Bearer {args.token}")
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, time.time() - t0, r.read().decode()[:200]
    except urllib.error.HTTPError as e:
        return e.code, time.time() - t0, e.read().decode()[:200]
    except Exception as e:  # noqa: BLE001 - workload measurement records all failures
        return 0, time.time() - t0, str(e)[:200]

ingest_results: list[tuple[int, float]] = []
read_results: list[tuple[str, int, float]] = []
lock = threading.Lock()
stop_readers = threading.Event()

def ingest_worker(indices):
    out = []
    for i in indices:
        status, lat, _ = call("POST", "/episodes", {
            "sessionId": f"load-{i % 8}", "messageId": f"load-{i}", "text": text_for(i),
        })
        out.append((status, lat))
    with lock: ingest_results.extend(out)

def reader_worker(rid: int):
    n = 0
    while not stop_readers.is_set():
        path, tok = ("/search?q=Acme", True) if n % 2 == 0 else ("/health", False)
        status, lat, _ = call("GET", path, None, token=tok, timeout=60)
        with lock: read_results.append((path, status, lat))
        n += 1

def pct(xs, q):
    if not xs: return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, int(q * len(s)))] * 1000, 1)

indices = list(range(args.offset, args.offset + args.count))
chunks = [indices[i::args.workers] for i in range(args.workers)]
readers = [threading.Thread(target=reader_worker, args=(r,), daemon=True) for r in range(args.readers)]
for t in readers: t.start()
t0 = time.time()
threads = [threading.Thread(target=ingest_worker, args=(c,)) for c in chunks]
for t in threads: t.start()
for t in threads: t.join()
elapsed = time.time() - t0
stop_readers.set()
for t in readers: t.join(timeout=10)

ing_lat = [lat for _, lat in ingest_results]
ok = sum(1 for s, _ in ingest_results if s in (200, 201))
summary = {
    "count": args.count, "offset": args.offset, "elapsedSec": round(elapsed, 1),
    "ingestOk": ok, "ingestErrors": len(ingest_results) - ok,
    "ingestLatencyMs": {"p50": pct(ing_lat, 0.5), "p95": pct(ing_lat, 0.95), "max": round(max(ing_lat) * 1000, 1) if ing_lat else None},
    "throughputPerSec": round(ok / elapsed, 2) if elapsed else None,
    "reads": {},
}
for path in sorted({p for p, _, _ in read_results}):
    rs = [(s, l) for p, s, l in read_results if p == path]
    summary["reads"][path] = {
        "count": len(rs), "ok": sum(1 for s, _ in rs if s == 200),
        "p50Ms": pct([l for _, l in rs], 0.5), "p95Ms": pct([l for _, l in rs], 0.95),
    }
print(json.dumps(summary, indent=2))
if args.out:
    import io
    io.open(args.out, "w", encoding="utf-8").write(json.dumps(summary, indent=2) + "\n")
