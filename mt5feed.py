"""Publishes what a running MetaTrader 5 terminal sees, as JSON over HTTP.

The MetaTrader5 Python package is a native Windows module: it talks to the terminal
through local IPC and there is no Linux build of it. Keeping it in a process of its own,
behind plain HTTP, is what lets the rest of the site stay platform-neutral — on Windows
this runs natively beside serve.py, and on a Linux host it runs inside Wine (terminal,
Windows Python and this file), while serve.py stays native and only fetches a URL.

    python mt5feed.py [port]

Two routes, both read-only:

    /quotes?symbols=ITSA4,ITSAV120   bid, ask, mid and last trade for each symbol
    /health                          whether the terminal is connected, and to what

Nothing here places orders or reads positions: the terminal is used as a price feed and
the login in mt5.json, when there is one, only has to be able to see quotes.
"""

import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent
CONFIG_FILE = ROOT / "mt5.json"
PORT = 8765
# The terminal answers from its own cache, so asking twice in the same second is waste.
TICK_TTL = 2.0
# An option nobody has touched since the open still carries yesterday's tick.
STALE = 30 * 60

try:
    import MetaTrader5 as mt5
except ImportError:  # the whole point of the bridge: this is where that ends
    mt5 = None

# The MetaTrader5 module keeps one connection per process and is not thread-safe.
_lock = threading.Lock()
_ticks = {}
_state = {"connected": False, "error": None, "account": None, "server": None, "at": None}


def config():
    try:
        return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def connect():
    """Attaches to a terminal already open, or starts the one mt5.json points at."""
    if mt5 is None:
        _state.update(connected=False,
                      error="pacote MetaTrader5 ausente (pip install MetaTrader5, só Windows)")
        return False
    if mt5.terminal_info() is not None:
        return True
    settings = config()
    kwargs = {}
    for key in ("path", "login", "password", "server", "portable", "timeout"):
        if settings.get(key) not in (None, ""):
            kwargs[key] = settings[key]
    if "login" in kwargs:
        kwargs["login"] = int(kwargs["login"])
    if not mt5.initialize(**kwargs):
        code, message = mt5.last_error()
        _state.update(connected=False, error=f"initialize falhou: {code} {message}")
        return False
    account = mt5.account_info()
    _state.update(connected=True, error=None,
                  account=getattr(account, "login", None),
                  server=getattr(account, "server", None))
    return True


def quote(symbol):
    """Bid, ask and last trade for one symbol, with the age of the tick left visible."""
    info = mt5.symbol_info(symbol)
    if info is None:
        return {"error": "símbolo desconhecido no terminal"}
    if not info.visible and not mt5.symbol_select(symbol, True):
        return {"error": "símbolo fora do Market Watch e não pôde ser incluído"}
    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        return {"error": "sem tick"}
    bid = tick.bid or None
    ask = tick.ask or None
    last = tick.last or None
    mid = (bid + ask) / 2 if bid and ask else None
    at = tick.time or None
    return {
        "bid": bid, "ask": ask, "last": last, "mid": mid,
        # What a position should be marked at: the book when there is one, the last trade
        # when there is not. Which of the two it was is said, not guessed at downstream.
        "price": mid or last or bid or ask,
        "source": "book" if mid else ("last" if last else "side"),
        "at": at,
        "stale": bool(at and time.time() - at > STALE),
        "volume": getattr(tick, "volume", None),
    }


def quotes(symbols):
    now = time.time()
    out = {}
    with _lock:
        if not connect():
            return {symbol: {"error": _state["error"]} for symbol in symbols}
        for symbol in symbols:
            cached = _ticks.get(symbol)
            if cached and now - cached["asked"] < TICK_TTL:
                out[symbol] = cached["data"]
                continue
            try:
                data = quote(symbol)
            except Exception as error:  # a terminal that died mid-call is a fetch failure
                data = {"error": str(error)}
            _ticks[symbol] = {"asked": now, "data": data}
            out[symbol] = data
        _state["at"] = now
    return out


def health():
    with _lock:
        connect()
        terminal = mt5.terminal_info() if mt5 is not None else None
        return {**_state,
                "package": mt5 is not None,
                "terminal": getattr(terminal, "name", None),
                "tradeAllowed": getattr(terminal, "trade_allowed", None),
                "connectedToServer": getattr(terminal, "connected", None)}


class Handler(BaseHTTPRequestHandler):
    def send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        route = urlparse(self.path)
        if route.path == "/health":
            self.send_json(health())
            return
        if route.path == "/quotes":
            asked = parse_qs(route.query).get("symbols", [""])[0]
            symbols = [s.strip().upper() for s in asked.split(",") if s.strip()]
            self.send_json(quotes(symbols) if symbols else {})
            return
        self.send_error(404)

    def log_message(self, *args):
        """One line per fetch would drown the terminal the alerts are read in."""


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else PORT
    state = health()
    print(f"http://127.0.0.1:{port}")
    if state["connected"]:
        print(f"MT5: conta {state['account']} em {state['server']}")
    else:
        print(f"MT5: {state['error']}")
        print("O site continua funcionando sem esta ponte, com a série estimada pelo modelo.")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
