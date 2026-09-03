"""Serves the page and proxies quotes.

Browsers cannot call the quote API directly (no CORS headers), so the static
server doubles as a thin proxy at /api/quotes?tickers=A,B,C and answers with the
current price plus the monthly closes used to price each payment.

    python serve.py [port]
"""

import json
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
CACHE_DIR = ROOT / ".cache"
CACHE_TTL = 30 * 60  # seconds
PROFILE_TTL = 30 * 24 * 60 * 60  # a fund's name and industry outlive its price
CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=5y&interval=1mo"
SEARCH_URL = "https://query2.finance.yahoo.com/v1/finance/search?q={symbol}&quotesCount=1&newsCount=0"
TIMEOUT = 15

_lock = threading.Lock()
_stores = {"quotes": {}, "profiles": {}}


def _load_cache():
    for name, store in _stores.items():
        try:
            store.update(json.loads((CACHE_DIR / f"{name}.json").read_text(encoding="utf-8")))
        except (OSError, ValueError):
            pass


def _save_cache(name):
    try:
        CACHE_DIR.mkdir(exist_ok=True)
        (CACHE_DIR / f"{name}.json").write_text(json.dumps(_stores[name]), encoding="utf-8")
    except OSError:
        pass


def get_json(url):
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
        return json.load(response)


def cached(name, ttl, ticker, fetch):
    """One entry per ticker per store, with the stale copy as the fallback."""
    now = time.time()
    with _lock:
        entry = _stores[name].get(ticker)
    if entry and now - entry["at"] < ttl:
        return entry["data"]

    try:
        data = fetch(ticker)
    except (urllib.error.URLError, KeyError, IndexError, ValueError, TimeoutError) as error:
        if entry:  # stale beats nothing when the API is unreachable
            return entry["data"]
        return {"error": str(error)}

    with _lock:
        _stores[name][ticker] = {"at": now, "data": data}
        _save_cache(name)
    return data


def symbol_for(ticker):
    """B3 tickers on the quote API carry a .SA suffix."""
    return ticker if "." in ticker else ticker + ".SA"


def fetch(ticker):
    payload = get_json(CHART_URL.format(symbol=urllib.parse.quote(symbol_for(ticker))))
    result = payload["chart"]["result"][0]
    meta = result["meta"]
    offset = timedelta(seconds=meta.get("gmtoffset", 0))

    closes = {}
    stamps = result.get("timestamp") or []
    values = (result.get("indicators", {}).get("quote") or [{}])[0].get("close") or []
    for stamp, close in zip(stamps, values):
        if close is None:
            continue
        month = (datetime.fromtimestamp(stamp, timezone.utc) + offset).strftime("%Y-%m")
        closes[month] = round(close, 4)

    price = meta.get("regularMarketPrice")
    if price is None and closes:
        price = closes[max(closes)]
    return {"price": price, "currency": meta.get("currency", "BRL"), "closes": closes}


def fetch_profile(ticker):
    """A statement has no fund profile; the search endpoint names the fund and its industry."""
    payload = get_json(SEARCH_URL.format(symbol=urllib.parse.quote(symbol_for(ticker))))
    found = (payload.get("quotes") or [{}])[0]
    return {
        "name": found.get("longname") or found.get("shortname"),
        "industry": found.get("industry"),
    }


def describe(ticker):
    return {**cached("quotes", CACHE_TTL, ticker, fetch),
            **cached("profiles", PROFILE_TTL, ticker, fetch_profile)}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.startswith("/api/quotes"):
            self.send_quotes()
            return
        super().do_GET()

    def send_quotes(self):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        tickers = [t.strip().upper() for t in query.get("tickers", [""])[0].split(",") if t.strip()]
        tickers = list(dict.fromkeys(tickers))[:120]

        with ThreadPoolExecutor(max_workers=8) as pool:
            quotes = dict(zip(tickers, pool.map(describe, tickers)))

        body = json.dumps(quotes).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        """The page is edited while it is open; a cached copy would hide the change."""
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        if "/api/quotes" in self.path or self.path.endswith((".html", "/")):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    _load_cache()
    print(f"http://localhost:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
