"""Serves the page, proxies quotes and reads the CVM monthly filings.

Browsers cannot call either source directly (no CORS headers), so the static
server doubles as a thin proxy. /api/quotes?tickers=A,B,C answers with the current
price, the monthly closes used to price each payment and the dividends the quote API
knows about; /api/funds?tickers=A,B,C answers with net assets, book value per share,
shareholders and what each fund holds, taken from the monthly reports every Brazilian
REIT files with the CVM; /api/stocks?tickers=A,B,C answers with the sector and the
figures behind a company, which no fund filing covers; /api/crypto?tickers=BTCUSDT
answers with the spot price of a trading pair, asked of the exchange that priced it;
/api/options?tickers=ITSA4,PETR4 answers with every put series B3 listed for those shares
in its last published session — strike, expiration, closing premium and the best bid and
ask — alongside the closing price of the share itself and the day's CDI;
/api/live?tickers=ITSA4 answers with just the current price of a share, refreshed by the
minute, for a position being watched while the session runs; /api/marks?series=ITSAV120
answers with what the option itself is being quoted at, when a MetaTrader 5 terminal is
feeding mt5feed.py; /api/trades is the ledger of option operations, kept in data/trades.json
so a closed browser does not take the watch list with it, and /api/alerts reports what the
watcher has done with it. On its own thread the watcher reprices every open operation and
sends a WhatsApp message when one reaches the profit it was asked about.

    python serve.py [port]
"""

import base64
import csv
import http.cookiejar
import io
import json
import math
import os
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
CACHE_DIR = ROOT / ".cache"
CACHE_TTL = 30 * 60  # seconds
PROFILE_TTL = 30 * 24 * 60 * 60  # a fund's name and industry outlive its price
USER_AGENT = "Mozilla/5.0"
CHART_URL = ("https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
             "?range=5y&interval=1mo&events=div")
SEARCH_URL = "https://query2.finance.yahoo.com/v1/finance/search?q={symbol}&quotesCount=1&newsCount=0"
SUMMARY_URL = ("https://query1.finance.yahoo.com/v10/finance/quoteSummary/{symbol}"
               "?modules=assetProfile,summaryDetail,defaultKeyStatistics,financialData,calendarEvents&crumb={crumb}")
COOKIE_URL = "https://fc.yahoo.com"
CRUMB_URL = "https://query1.finance.yahoo.com/v1/test/getcrumb"
STOCK_TTL = 24 * 60 * 60  # balance sheets are quarterly; a day is fresh enough
FII_URL = "https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_{year}.zip"
FIAGRO_URL = "https://dados.cvm.gov.br/dados/FIAGRO/DOC/INF_MENSAL/DADOS/inf_mensal_fiagro_{month}.zip"
FUNDS_TTL = 7 * 24 * 60 * 60  # the filings are monthly, and late
SPOT_URL = "https://api.binance.com/api/v3/ticker/price?symbol={pair}"
SPOT_TTL = 30 * 60  # a spot price ages like any other quote
COTAHIST_URL = "https://bvmf.bmfbovespa.com.br/InstDados/SerHist/COTAHIST_D{stamp}.ZIP"
OPTIONS_TTL = 60 * 60  # one file per session, published after the close
YEAR_URL = "https://bvmf.bmfbovespa.com.br/InstDados/SerHist/COTAHIST_A{year}.ZIP"
IV_TTL = 12 * 60 * 60  # the yearly file gains one session a day
IV_NEAR, IV_FAR = 8, 45  # the term a volatility is read at: past the noise, short of the tail
RATE_URL = "https://api.bcb.gov.br/dados/serie/bcdata.sgs.4389/dados/ultimos/1?formato=json"
RATE_TTL = 24 * 60 * 60  # the CDI is fixed once a day
LIVE_URL = ("https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
            "?range=1d&interval=1m")
LIVE_TTL = 60  # a price being watched through the session, not one filed against a month
TIMEOUT = 15

# The option chain is published once, after the close; the share is not. A watched position
# is repriced against the live share with the volatility the session's premium implied, so
# it moves with the market instead of once a day.
MT5_FILE = ROOT / "mt5.json"
MT5_URL = "http://127.0.0.1:8765"  # mt5feed.py, which owns the terminal
MT5_TTL = 5  # the bridge caches the terminal's own tick; this only stops a stampede
MT5_BACKOFF = 30  # a bridge that is not running is not asked again for this long
MT5_TIMEOUT = 3  # local, so slow means broken
NOTIFY_FILE = ROOT / "notify.json"
DATA_DIR = ROOT / "data"  # the ledger is not a cache: nothing here is ever thrown away
TRADES_FILE = DATA_DIR / "trades.json"
ALERTS_FILE = CACHE_DIR / "alerts.json"  # where the watch list lived, read once to migrate
MAX_TRADES = 400
ALERT_TICK = 60  # seconds between passes over the watch list
ALERT_TRIGGER = 0.5  # half the premium captured, unless the page asks for another share
ALERT_CEILING = 0.45  # the delta at which a sold put stops being a rental and becomes a bet
# How far the open result may run against the operation before it is worth being told. A
# sold put can lose several times what it took in, so one whole premium against is already
# the usual stop; a bought one can only ever lose the premium, so half of it is the limit.
ALERT_STOP = {"sell": 1.0, "buy": 0.5}
CALLMEBOT_URL = "https://api.callmebot.com/whatsapp.php"
TWILIO_URL = "https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json"
TWILIO_SANDBOX = "+14155238886"
YEAR = 252

# Sessions B3 does not hold, as in app.js: both count the same days or they disagree.
B3_CLOSED = {
    "2026-01-01", "2026-02-16", "2026-02-17", "2026-04-03", "2026-04-21", "2026-05-01",
    "2026-06-04", "2026-09-07", "2026-10-12", "2026-11-02", "2026-11-20", "2026-12-24",
    "2026-12-25", "2026-12-31",
    "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-04-21", "2027-05-01",
    "2027-05-27", "2027-09-07", "2027-10-12", "2027-11-02", "2027-11-15", "2027-11-20",
    "2027-12-24", "2027-12-25", "2027-12-31",
    "2028-01-01", "2028-02-28", "2028-02-29", "2028-04-14", "2028-04-21", "2028-05-01",
    "2028-06-15", "2028-09-07", "2028-10-12", "2028-11-02", "2028-11-15", "2028-11-20",
    "2028-12-25", "2028-12-29",
}

_lock = threading.Lock()
_stores = {"quotes": {}, "profiles": {}, "funds": {}, "stocks": {}, "coins": {},
           "options": {}, "rates": {}, "live": {}, "iv": {}}
_mt5_lock = threading.Lock()
_mt5 = {"until": 0.0, "at": None, "feed": None, "error": None}
_desk_lock = threading.Lock()
_desk = {"trades": [], "alerts": {"on": False, "trigger": ALERT_TRIGGER}, "fired": {},
         "at": None, "checked": None, "sent": None}
_session_lock = threading.Lock()
_session = None
_chain_lock = threading.Lock()
_chain = None


def _load_cache():
    _load_desk()
    for name, store in _stores.items():
        if name == "live":  # a price that ages in a minute is not worth reloading
            continue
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


def asking(url):
    return urllib.request.Request(url, headers={"User-Agent": USER_AGENT})


def get_json(url, timeout=TIMEOUT):
    with urllib.request.urlopen(asking(url), timeout=timeout) as response:
        return json.load(response)


def cached(name, ttl, ticker, fetch, save=True):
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
        if save:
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

    # Ex-dividend dates, which the statement does not carry: three months of payments
    # say nothing about how often a company pays, and five years of these do.
    paid = {}
    for event in ((result.get("events") or {}).get("dividends") or {}).values():
        month = (datetime.fromtimestamp(event["date"], timezone.utc) + offset).strftime("%Y-%m")
        paid[month] = round(paid.get(month, 0) + event["amount"], 6)

    price = meta.get("regularMarketPrice")
    if price is None and closes:
        price = closes[max(closes)]
    return {"price": price, "currency": meta.get("currency", "BRL"),
            "closes": closes, "dividends": paid}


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


def fetch_coin(pair):
    """The exchange that exported the orders also prices them, so the pair needs no
    translation: RONINUSDT is asked for as RONINUSDT."""
    payload = get_json(SPOT_URL.format(pair=urllib.parse.quote(pair)))
    return {"price": float(payload["price"])}


# ------------------------------------------------------------------ company figures


def open_session():
    """The company endpoint answers only to a cookie and the crumb minted for it."""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    try:
        opener.open(asking(COOKIE_URL), timeout=TIMEOUT)
    except urllib.error.HTTPError:
        pass  # the request fails and still hands over the cookie, which is the point
    with opener.open(asking(CRUMB_URL), timeout=TIMEOUT) as response:
        return opener, response.read().decode().strip()


def get_summary(ticker):
    """One session for the whole process, minted again when the crumb ages out."""
    global _session
    for attempt in (1, 2):
        with _session_lock:
            if _session is None:
                _session = open_session()
            opener, crumb = _session
        url = SUMMARY_URL.format(symbol=urllib.parse.quote(symbol_for(ticker)),
                                 crumb=urllib.parse.quote(crumb))
        try:
            with opener.open(asking(url), timeout=TIMEOUT) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code not in (401, 403) or attempt == 2:
                raise
            with _session_lock:
                _session = None
    raise ValueError("no crumb")


def figure(section, field, scale=1):
    """Every number arrives wrapped in a formatting envelope, or does not arrive."""
    value = section.get(field)
    if isinstance(value, dict):
        value = value.get("raw")
    return round(value * scale, 6) if isinstance(value, (int, float)) else None


BRT = timezone(timedelta(hours=-3))


def _day(value):
    """A filing date as the exchange would read it, not as UTC would round it."""
    stamp = value.get("raw") if isinstance(value, dict) else value
    if not isinstance(stamp, (int, float)):
        return None
    return datetime.fromtimestamp(stamp, BRT).strftime("%Y-%m-%d")


def company_dates(result):
    """The dates already on a company's calendar, which an option has to live through.

    Two of them matter to a series and neither is in its premium. Results day moves the
    share and does not say which way, so it is risk without direction. The ex-dividend
    day moves it down by about the dividend, which is direction without doubt, and the
    model that prices these series does not discount dividends at all. Results arrive as
    one date once confirmed and as a two-date window while the company still calls it an
    estimate; the provider carries them for some Brazilian tickers and not others, so an
    empty list means unknown, never none.
    """
    events = (result.get("calendarEvents") or {}).get("earnings") or {}
    days = {_day(entry) for entry in events.get("earningsDate") or []}
    return {
        "dates": sorted(day for day in days if day),
        "estimated": bool(events.get("isEarningsDateEstimate")),
        "exDividend": _day((result.get("calendarEvents") or {}).get("exDividendDate")),
    }


def fetch_stock(ticker):
    """What a share is and what stands behind it: sector, size, and the ratios that say
    whether the dividend comes out of profit or out of the balance sheet."""
    result = (get_summary(ticker)["quoteSummary"]["result"] or [{}])[0]
    profile = result.get("assetProfile") or {}
    detail = result.get("summaryDetail") or {}
    stats = result.get("defaultKeyStatistics") or {}
    books = result.get("financialData") or {}

    paid_out = figure(detail, "dividendYield") or figure(detail, "trailingAnnualDividendYield")
    return {
        "sector": profile.get("sector"),
        "industry": profile.get("industry"),
        "marketCap": figure(detail, "marketCap") or figure(stats, "marketCap"),
        # A yield quoted as 11.68 and one quoted as 0.1168 are the same number.
        "dividendYield": paid_out / 100 if paid_out and paid_out > 1 else paid_out,
        "payout": figure(detail, "payoutRatio"),
        "earnings": figure(detail, "trailingPE"),
        "priceToBook": figure(stats, "priceToBook"),
        "returnOnEquity": figure(books, "returnOnEquity"),
        "margin": figure(books, "profitMargins"),
        # Filed as a percentage of equity; kept as the fraction the rest of the payload uses.
        "debt": figure(books, "debtToEquity", 0.01),
        "revenueGrowth": figure(books, "revenueGrowth"),
        "earningsGrowth": figure(books, "earningsGrowth"),
        "report": company_dates(result),
    }


# ------------------------------------------------------------------ CVM filings

def download(url):
    with urllib.request.urlopen(asking(url), timeout=60) as response:
        return response.read()


def read_table(archive, name):
    """The CVM ships semicolon-separated latin-1 CSVs inside a yearly zip."""
    with archive.open(name) as handle:
        return list(csv.DictReader(io.TextIOWrapper(handle, encoding="latin-1"), delimiter=";"))


def newest_by(rows, key):
    """One row per fund: the filings repeat every month, and versions repeat within it."""
    newest = {}
    for row in rows:
        identifier = row.get(key)
        if not identifier:
            continue
        current = newest.get(identifier)
        if not current or row["Data_Referencia"] > current["Data_Referencia"]:
            newest[identifier] = row
    return newest


def number(row, *fields):
    total = 0.0
    for field in fields:
        try:
            total += float(row.get(field) or 0)
        except ValueError:
            pass
    return total


def share_out(held):
    """What the money is in, as fractions of itself. Cash and receivables are left out:
    every fund carries them, so they say nothing about the strategy."""
    total = sum(value for value in held.values() if value > 0)
    if total <= 0:
        return None
    return {name: round(value / total, 4) for name, value in held.items() if value > 0}


def ratio(value, base):
    """Zero is an answer here — no debt, nothing overdue — and missing is not."""
    return round(value / base, 4) if base else None


def series_by_fund(rows, key):
    """Every month a fund filed, oldest first, keeping the last version of each."""
    filed = {}
    for row in rows:
        filed.setdefault(row[key], {})[row["Data_Referencia"]] = row
    return {fund: [row for _, row in sorted(months.items())] for fund, months in filed.items()}


def book_trend(filings, field="Valor_Patrimonial_Cotas"):
    """Book value per share across the filed months. A fund distributing more than it
    earns shows it here months before the price does."""
    values = [value for value in (number(row, field) for row in filings) if value > 0]
    if len(values) < 3:
        return None
    return {"change": round(values[-1] / values[0] - 1, 4), "months": len(values) - 1}


FII_BUCKETS = {
    "cri": ("CRI", "CRI_CRA", "CEPAC"),
    "lci": ("LCI", "LCI_LCA", "LIG", "Letras_Hipotecarias"),
    "divida": ("Debentures", "Cedulas_Debentures", "Notas_Promissorias",
               "Certificados_Deposito_Valores_Mobiliarios"),
    "imoveis": ("Terrenos", "Imoveis_Renda_Acabados", "Imoveis_Renda_Construcao",
                "Imoveis_Venda_Acabados", "Imoveis_Venda_Construcao", "Outros_Direitos_Reais"),
    "sociedades": ("Acoes_Sociedades_Atividades_FII", "Cotas_Sociedades_Atividades_FII"),
    "fundos": ("FII", "Outras_Cotas_FI", "Fundo_Acoes"),
    "creditorios": ("FDIC", "FIP"),
    "acoes": ("Acoes", "Bonus_Subscricao"),
}
AGRO_BUCKETS = {
    "cri": ("Titulos_Securitizacao",),
    "divida": ("Titulos_Divida_Corporativa",),
    "credito": ("Valor_Titulos_Credito", "Demais_Direitos_Creditorios"),
    "imoveis": ("Imoveis_Rurais",),
    "sociedades": ("Participacoes_Societarias",),
    "fundos": ("Cotas_Fundos_Investimento",),
    "acoes": ("Acoes_Certificados_Deposito",),
}
UNDER_CONSTRUCTION = ("Terrenos", "Imoveis_Renda_Construcao", "Imoveis_Venda_Construcao")


def holdings(row, buckets):
    held = {name: number(row, *fields) for name, fields in buckets.items()}
    # Only the parent line is filled when a fund does not break its properties down.
    held["imoveis"] = held["imoveis"] or number(row, "Direitos_Bens_Imoveis")
    return share_out(held)


def read_fii(index):
    year = datetime.now().year
    for attempt in (year, year - 1):
        try:
            archive = zipfile.ZipFile(io.BytesIO(download(FII_URL.format(year=attempt))))
            break
        except (urllib.error.URLError, zipfile.BadZipFile):
            continue
    else:
        return

    # Per fund, not per ISIN: two funds can carry the same code, one of them stale.
    general = newest_by(read_table(archive, f"inf_mensal_fii_geral_{attempt}.csv"), "CNPJ_Fundo_Classe")
    history = series_by_fund(read_table(archive, f"inf_mensal_fii_complemento_{attempt}.csv"),
                             "CNPJ_Fundo_Classe")
    sheet = newest_by(read_table(archive, f"inf_mensal_fii_ativo_passivo_{attempt}.csv"), "CNPJ_Fundo_Classe")

    for cnpj, row in general.items():
        code = (row.get("Codigo_ISIN") or "")[2:6]
        if len(code) != 4 or not code.isalpha():
            continue
        filings = history.get(cnpj, [])
        complement = filings[-1] if filings else {}
        assets = sheet.get(cnpj, {})
        worth = number(complement, "Patrimonio_Liquido") or None
        invested = number(assets, "Total_Investido")
        index.setdefault(code, []).append({
            "name": row["Nome_Fundo_Classe"],
            "cnpj": cnpj,
            "month": (complement.get("Data_Referencia") or row["Data_Referencia"])[:7],
            "netWorth": worth,
            "bookValue": number(complement, "Valor_Patrimonial_Cotas") or None,
            "holders": int(number(complement, "Total_Numero_Cotistas")) or None,
            "holds": holdings(assets, FII_BUCKETS),
            "building": ratio(number(assets, *UNDER_CONSTRUCTION), invested),
            "leverage": ratio(number(assets, "Obrigacoes_Securitizacao_Recebiveis",
                                     "Obrigacoes_Aquisicao_Imoveis"), worth),
            "book": book_trend(filings),
            "amortized": round(sum(number(f, "Percentual_Amortizacao_Cotas_Mes")
                                   for f in filings), 6) or None,
        })


def read_fiagro(index):
    """Agribusiness funds file the same report in a dataset of their own, one month per
    archive, so there is a single filing to read and no book value trend to take."""
    month = datetime.now().replace(day=1)
    for _ in range(6):
        month = (month - timedelta(days=1)).replace(day=1)
        stamp = month.strftime("%Y%m")
        try:
            archive = zipfile.ZipFile(io.BytesIO(download(FIAGRO_URL.format(month=stamp))))
        except (urllib.error.URLError, zipfile.BadZipFile):
            continue
        for row in read_table(archive, f"inf_mensal_fiagro_{stamp}.csv"):
            code = (row.get("Codigo_ISIN") or "")[2:6]
            if len(code) != 4 or not code.isalpha() or code in index:
                continue
            worth = number(row, "Patrimonio_Liquido") or None
            index[code] = [{
                "name": row["Nome_Classe"],
                "cnpj": row["CNPJ_Classe"],
                "month": row["Data_Referencia"][:7],
                "netWorth": worth,
                "bookValue": number(row, "Valor_Patrimonial_Cotas") or None,
                "holders": int(number(row, "Numero_Cotistas")) or None,
                "holds": holdings(row, AGRO_BUCKETS),
                "leverage": ratio(number(row, "Obrigacoes_Aquisicao_Ativos"), worth),
                # Only this dataset ages its receivables, and a late one is a late one.
                "overdue": ratio(number(row, "Vencidos"),
                                 number(row, "Vencidos", "A_Vencer")),
            }]
        return


def build_funds(_):
    """ISIN root to the filings under it — plural, because a fund that changed its name
    keeps the code and the next fund to use it files under the same one."""
    index = {}
    read_fii(index)
    read_fiagro(index)
    if not index:
        raise ValueError("no CVM filings")
    return index


NOISE = set("FUNDO FUNDOS INVESTIMENTO INVESTIMENTOS IMOBILIARIO IMOBILIARIA IMOB FDO "
            "INV FII CLASSE UNICA RESPONSABILIDADE LIMITADA RESP LTDA RL".split())


def words(name):
    """The words that tell two funds apart, without accents or boilerplate."""
    plain = unicodedata.normalize("NFKD", name.upper()).encode("ascii", "ignore").decode()
    letters = "".join(character if character.isalnum() else " " for character in plain)
    return {word for word in letters.split() if len(word) > 1 and word not in NOISE}


def by_name(filings, name):
    """The filing whose fund is the one being asked about. Only an unambiguous winner
    counts: families of near-identically named funds are the norm here."""
    asked = words(name or "")
    if not asked or not filings:
        return None
    ranked = sorted((len(asked & words(filing["name"])) / len(asked | words(filing["name"])), position)
                    for position, filing in enumerate(filings))
    best, position = ranked[-1]
    runner_up = ranked[-2][0] if len(ranked) > 1 else 0
    return filings[position] if best >= 0.5 and best > runner_up else None


def fundamentals(tickers):
    """Ticker to filing, joined on the ISIN: MXRF11 files under BRMXRFCTF008. When the
    code answers with nothing or with more than one fund, the name decides."""
    index = cached("funds", FUNDS_TTL, "index", build_funds)
    if "error" in index:
        return {ticker: {} for ticker in tickers}

    every = None
    found = {}
    for ticker in tickers:
        options = index.get(ticker[:4].upper(), [])
        if len(options) == 1:
            found[ticker] = options[0]
            continue
        if not options:
            every = every or [filing for filings in index.values() for filing in filings]
        profile = cached("profiles", PROFILE_TTL, ticker, fetch_profile)
        found[ticker] = by_name(options or every, profile.get("name")) or {}
    return found


# ------------------------------------------------------------------ option series

# B3 publishes one fixed-width file per session, and every series that traded that day is
# a line in it: the strike and the expiration of an option, which no quote API carries for
# this market, come from there and from nowhere else that is official.

SPOT_MARKET = "010"
PUT_MARKET = "080"


def piece(line, start, end):
    return line[start - 1:end].strip()


def cents(line, start, end):
    try:
        return round(int(line[start - 1:end]) / 100, 4)
    except ValueError:
        return 0.0


def parse_session(archive):
    """Puts by the ISIN of the share they are written on, and the ISIN of each share by
    its ticker: the option line names the underlying only by that code."""
    shares, puts = {}, {}
    with archive.open(archive.namelist()[0]) as handle:
        for line in io.TextIOWrapper(handle, encoding="latin-1"):
            if line[:2] != "01":
                continue
            market = piece(line, 25, 27)
            if market == SPOT_MARKET:
                shares[piece(line, 13, 24)] = {"isin": piece(line, 231, 242),
                                               "close": cents(line, 109, 121)}
            elif market == PUT_MARKET:
                expiry = piece(line, 203, 210)
                puts.setdefault(piece(line, 231, 242), []).append({
                    "ticker": piece(line, 13, 24),
                    "strike": cents(line, 189, 201),
                    "expiry": f"{expiry[:4]}-{expiry[4:6]}-{expiry[6:]}",
                    "last": cents(line, 109, 121),
                    "bid": cents(line, 122, 134),
                    "ask": cents(line, 135, 147),
                    "trades": int(piece(line, 148, 152) or 0),
                    "contracts": int(piece(line, 153, 170) or 0),
                })
    return shares, puts


def latest_session():
    """The newest session on file. Today's appears only after the close, so the walk back
    starts at today and stops at the first day that has one — a week covers any holiday."""
    global _chain
    now = time.time()
    with _chain_lock:
        if _chain and now - _chain[0] < OPTIONS_TTL:
            return _chain[1]

    day = datetime.now()
    for _ in range(8):
        try:
            archive = zipfile.ZipFile(io.BytesIO(download(COTAHIST_URL.format(
                stamp=day.strftime("%d%m%Y")))))
        except (urllib.error.URLError, zipfile.BadZipFile):
            day -= timedelta(days=1)
            continue
        shares, puts = parse_session(archive)
        session = (day.strftime("%Y-%m-%d"), shares, puts)
        with _chain_lock:
            _chain = (now, session)
        return session
    raise ValueError("no B3 session file")


def fetch_rate(_):
    """The rate the model discounts with: the CDI, as the central bank published it."""
    payload = get_json(RATE_URL)
    return {"rate": round(float(payload[-1]["valor"].replace(",", ".")) / 100, 6)}


def fetch_options(ticker):
    session, shares, puts = latest_session()
    share = shares.get(ticker)
    rate = cached("rates", RATE_TTL, "cdi", fetch_rate).get("rate")
    if not share:
        return {"session": session, "close": None, "rate": rate, "puts": []}
    return {"session": session, "close": share["close"], "rate": rate,
            "puts": sorted(puts.get(share["isin"], []),
                           key=lambda put: (put["expiry"], put["strike"]))}


# ---- implied volatility, ranked against its own year

def atm_volatility(spot, puts, rate, day):
    """What the money was paying for volatility on one session.

    The reading has to come from the same series a seller would have been looking at, or
    the number drifts with whatever happened to trade: nearest to the money, inside the
    term the board works in, and printed that day, because a stale premium is a stale
    volatility wearing today's date.
    """
    near = [put for put in puts
            if put["trades"] > 0 and put["strike"] > 0
            and IV_NEAR <= workdays(day, put["expiry"]) <= IV_FAR]
    if not spot or not near:
        return None
    closest = min(near, key=lambda put: abs(put["strike"] - spot))
    premium = ((closest["bid"] + closest["ask"]) / 2
               if closest["bid"] > 0 and closest["ask"] > 0 else closest["last"])
    return implied_vol(premium, spot, closest["strike"], rate,
                       workdays(day, closest["expiry"]) / YEAR)


def parse_year(archive, tickers):
    """Every session of the year for a handful of shares, in two passes over one file.

    An option line names its underlying only by ISIN, and the ISIN is only on the share's
    own line, so the shares are read first and the puts second. Two passes over the same
    archive cost a few seconds and save holding the whole year of every listed company's
    options in memory to find four of them.
    """
    name = archive.namelist()[0]
    wanted = set(tickers)
    spots, isins = {}, {}
    with archive.open(name) as handle:
        for line in io.TextIOWrapper(handle, encoding="latin-1"):
            if line[:2] != "01" or piece(line, 25, 27) != SPOT_MARKET:
                continue
            ticker = piece(line, 13, 24)
            if ticker in wanted:
                isins[ticker] = piece(line, 231, 242)
                spots.setdefault(ticker, {})[stamp(line)] = cents(line, 109, 121)

    by_isin = {isin: ticker for ticker, isin in isins.items()}
    puts = {ticker: {} for ticker in isins}
    with archive.open(name) as handle:
        for line in io.TextIOWrapper(handle, encoding="latin-1"):
            if line[:2] != "01" or piece(line, 25, 27) != PUT_MARKET:
                continue
            ticker = by_isin.get(piece(line, 231, 242))
            if not ticker:
                continue
            expiry = piece(line, 203, 210)
            puts[ticker].setdefault(stamp(line), []).append({
                "strike": cents(line, 189, 201),
                "expiry": f"{expiry[:4]}-{expiry[4:6]}-{expiry[6:]}",
                "last": cents(line, 109, 121),
                "bid": cents(line, 122, 134),
                "ask": cents(line, 135, 147),
                "trades": int(piece(line, 148, 152) or 0),
            })
    return spots, puts


def stamp(line):
    day = piece(line, 3, 10)
    return f"{day[:4]}-{day[4:6]}-{day[6:]}"


def fetch_iv_history(key):
    """A year of at-the-money volatility per share, one reading a session.

    A rank needs a distribution and the daily file carries a single day, so the series is
    built from the yearly file B3 publishes — one download covers every session and every
    share asked for at once, which is why the cache key here is the whole set of shares
    rather than one of them. The rate used is today's CDI throughout: a month-dated
    option's implied volatility barely moves with it, and a year of daily CDI would buy
    a fourth decimal place nobody reads.
    """
    tickers = [one for one in key.split(",") if one]
    year = datetime.now().year
    archive = zipfile.ZipFile(io.BytesIO(download(YEAR_URL.format(year=year))))
    rate = cached("rates", RATE_TTL, "cdi", fetch_rate).get("rate") or 0.1
    spots, puts = parse_year(archive, tickers)
    series = {}
    for ticker, days in puts.items():
        read = {}
        for day, rows in days.items():
            vol = atm_volatility(spots[ticker].get(day), rows, rate, day)
            if vol:
                read[day] = vol
        series[ticker] = read
    return series


def iv_rank(tickers):
    """Where today's volatility sits in its own year, as a rank and as a percentile.

    Rank is the position between the year's lowest and highest reading, which is what a
    desk means by IV Rank; percentile is the share of sessions that priced volatility
    lower, which answers a different question and disagrees with rank whenever one spike
    stretched the range. Both are reported, because either alone misleads.
    """
    series = cached("iv", IV_TTL, ",".join(sorted(tickers)), fetch_iv_history)
    answer = {}
    for ticker in tickers:
        read = (series or {}).get(ticker) or {}
        days = sorted(read)
        if len(days) < 20:  # too few sessions to rank against
            answer[ticker] = {"days": len(days)}
            continue
        values = sorted(read.values())
        now = read[days[-1]]
        low, high = values[0], values[-1]
        answer[ticker] = {
            "iv": round(now, 6),
            "rank": round((now - low) / (high - low), 4) if high > low else None,
            "percentile": round(sum(1 for v in values if v < now) / len(values), 4),
            "low": round(low, 6), "high": round(high, 6),
            "median": round(values[len(values) // 2], 6),
            "days": len(days), "from": days[0], "to": days[-1],
        }
    return answer


# ---- the watcher: a position followed while the session runs, and the message it sends

def _read_json(path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback


def mt5_url():
    settings = _read_json(MT5_FILE, {})
    if settings.get("url"):
        return str(settings["url"]).rstrip("/")
    if settings.get("port"):
        return f"http://127.0.0.1:{int(settings['port'])}"
    return MT5_URL


def mt5_quotes(symbols):
    """What the terminal sees, or nothing — a feed that is off is not an error here.

    The MetaTrader5 package is Windows-only and talks to the terminal over local IPC, so
    it lives in mt5feed.py and is reached over HTTP. That is also what lets the terminal
    run under Wine on a Linux host while this server stays native.
    """
    if not symbols:
        return {}
    now = time.time()
    with _mt5_lock:
        if now < _mt5["until"]:
            return {}
    asked = urllib.parse.quote(",".join(sorted(set(symbols))))
    try:
        payload = get_json(f"{mt5_url()}/quotes?symbols={asked}", timeout=MT5_TIMEOUT)
    except (urllib.error.URLError, OSError, ValueError, TimeoutError) as error:
        with _mt5_lock:
            _mt5.update(until=now + MT5_BACKOFF, feed=None, error=str(error))
        return {}
    good = {symbol: quote for symbol, quote in payload.items()
            if isinstance(quote, dict) and not quote.get("error") and quote.get("price")}
    failure = next((quote.get("error") for quote in payload.values()
                    if isinstance(quote, dict) and quote.get("error")), None)
    with _mt5_lock:
        _mt5.update(at=now, feed="mt5" if good else None, error=None if good else failure)
        if not good:  # the bridge answered but the terminal has nothing: same as off
            _mt5["until"] = now + MT5_BACKOFF
    return good


def mt5_feed():
    with _mt5_lock:
        return {"feed": _mt5["feed"], "at": _mt5["at"], "error": _mt5["error"]}


def marks(series):
    """The option's own price, which only exists while a terminal is feeding it."""
    quotes = mt5_quotes(series)
    return {code: {"price": round(float(quote["price"]), 4),
                   "bid": quote.get("bid"), "ask": quote.get("ask"),
                   "last": quote.get("last"), "source": quote.get("source"),
                   "stale": quote.get("stale"), "at": quote.get("at")}
            for code, quote in quotes.items()}


def fetch_live(ticker):
    """Only the price, asked of the shortest range the chart API answers."""
    payload = get_json(LIVE_URL.format(symbol=urllib.parse.quote(symbol_for(ticker))))
    meta = payload["chart"]["result"][0]["meta"]
    price = meta.get("regularMarketPrice")
    if price is None:
        raise ValueError("sem preço")
    return {"price": round(float(price), 4),
            "close": meta.get("chartPreviousClose"),
            "at": meta.get("regularMarketTime")}


def live_prices(tickers, charts):
    """The terminal's price where there is one, the chart's where there is not."""
    feed = mt5_quotes(tickers)
    out = {}
    for ticker in tickers:
        chart = dict(charts.get(ticker) or {})
        quote = feed.get(ticker)
        if quote:
            # The chart still holds the previous close, which a tick does not carry.
            chart.update(price=round(float(quote["price"]), 4),
                         at=quote.get("at"), bid=quote.get("bid"), ask=quote.get("ask"),
                         source="mt5")
        elif chart:
            chart.setdefault("source", "chart")
        if chart:
            out[ticker] = chart
    return out


def today_iso():
    return datetime.now().strftime("%Y-%m-%d")


def workdays(start, end):
    """From one date, not counting it, to another, counting it — as app.js counts it."""
    if not start or not end or end <= start:
        return 0
    cursor = datetime.strptime(start, "%Y-%m-%d")
    stop = datetime.strptime(end, "%Y-%m-%d")
    days = 0
    while cursor < stop:
        cursor += timedelta(days=1)
        if cursor.weekday() < 5 and cursor.strftime("%Y-%m-%d") not in B3_CLOSED:
            days += 1
    return days


def normal_cdf(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def put_delta(spot, strike, rate, vol, time_left):
    """How much the put moves per real on the share, negative because it moves against it."""
    if not time_left > 0 or not vol > 0:
        return -1.0 if spot < strike else 0.0
    d1 = (math.log(spot / strike) + (rate + vol * vol / 2) * time_left) / (vol * math.sqrt(time_left))
    return -normal_cdf(-d1)


def put_price(spot, strike, rate, vol, time_left):
    """The same European put app.js prices, so the screen and the alert agree."""
    if not time_left > 0 or not vol > 0:
        return max(strike - spot, 0)
    d1 = (math.log(spot / strike) + (rate + vol * vol / 2) * time_left) / (vol * math.sqrt(time_left))
    d2 = d1 - vol * math.sqrt(time_left)
    return strike * math.exp(-rate * time_left) * normal_cdf(-d2) - spot * normal_cdf(-d1)


# ---- the ledger
#
# The operations used to live in the browser, which pushed a copy of the open ones here for
# the watcher to reprice. A tab that was closed took the watch list with it, and a closed
# tab is exactly when an alert is worth having. The server holds them now, and the page
# reads and writes them like any other client.

TRADE_TEXT = ("id", "ticker", "series", "side")
TRADE_NUMBER = ("qty", "premium", "fees", "strike", "spot", "exit", "vol")


def implied_vol(price, spot, strike, rate, time_left):
    """The volatility that makes the model agree with a premium, found by halving."""
    if not (price > 0 and spot > 0 and strike > 0 and time_left > 0):
        return None
    low, high = 0.01, 4.0
    if put_price(spot, strike, rate, high, time_left) < price:
        return None  # no volatility in range explains this premium, so none is claimed
    for _ in range(60):
        mid = (low + high) / 2
        if put_price(spot, strike, rate, mid, time_left) < price:
            low = mid
        else:
            high = mid
    return round((low + high) / 2, 6)


def chain_vol(trade, spot, rate, left):
    """What the session's own premium implies, for an operation carrying no volatility.

    The page works this out for every series on the board, but the watcher runs with no
    page in front of it and has to reach the same number on its own.
    """
    with _lock:
        entry = _stores["options"].get(trade["ticker"])
    puts = ((entry or {}).get("data") or {}).get("puts") or []
    put = next((one for one in puts if one.get("ticker") == trade["series"]), None)
    if not put:
        return None
    bid, ask, last = put.get("bid"), put.get("ask"), put.get("last")
    premium = (bid + ask) / 2 if bid and ask else last
    if not premium:
        return None
    return implied_vol(float(premium), spot, float(trade["strike"]), rate, left / YEAR)


def save_desk():
    """Written whole and swapped in, so a crash mid-write cannot leave half a ledger."""
    try:
        DATA_DIR.mkdir(exist_ok=True)
        draft = TRADES_FILE.with_suffix(".tmp")
        draft.write_text(json.dumps(_desk, indent=1, ensure_ascii=False), encoding="utf-8")
        os.replace(draft, TRADES_FILE)
    except OSError as error:
        print(f"[mesa] nao consegui gravar {TRADES_FILE.name}: {error}", flush=True)


def _load_desk():
    global _desk
    stored = _read_json(TRADES_FILE, None)
    if stored is None:
        # First run after the move: keep what the old watch list knew about itself.
        old = _read_json(ALERTS_FILE, {})
        stored = {"trades": [], "fired": old.get("fired") or {},
                  "alerts": {"on": bool(old.get("on")),
                             "trigger": float(old.get("trigger") or ALERT_TRIGGER)}}
    _desk = {**_desk, **stored}
    _desk["alerts"] = {"on": False, "trigger": ALERT_TRIGGER, "ceiling": ALERT_CEILING,
                       **(_desk.get("alerts") or {})}
    _desk["fired"] = {key: _fired_kinds(value)
                      for key, value in (_desk.get("fired") or {}).items()}
    _desk["trades"] = [one for one in map(clean_trade, _desk.get("trades") or []) if one]


def _fired_kinds(stored):
    """A record per alert kind. The watcher used to send one message per position and keep
    one flat record, and that message was always the profit one, so that is what it becomes."""
    if not isinstance(stored, dict):
        return {}
    return {"gain": stored} if "at" in stored else dict(stored)


def as_number(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def clean_trade(raw):
    """Only the fields the page and the watcher agree on, and only in the shapes they take."""
    if not isinstance(raw, dict):
        return None
    trade = {key: str(raw.get(key) or "").strip() for key in TRADE_TEXT}
    if not (trade["id"] and trade["ticker"] and trade["series"]):
        return None
    trade["ticker"] = trade["ticker"].upper()[:12]
    trade["series"] = trade["series"].upper()[:16]
    trade["side"] = "buy" if trade["side"] == "buy" else "sell"
    for key in TRADE_NUMBER:
        trade[key] = as_number(raw.get(key))
    if not (trade["qty"] and trade["qty"] > 0):
        return None
    if not (trade["premium"] and trade["premium"] > 0):
        return None
    if not (trade["strike"] and trade["strike"] > 0):
        return None
    trade["qty"] = int(trade["qty"])
    trade["fees"] = trade["fees"] or 0.0
    trade["expiry"] = str(raw.get("expiry") or "")[:10]
    trade["at"] = str(raw.get("at") or "")[:10] or today_iso()
    return trade


def open_trades():
    """Nothing to reprice in an operation already closed, and nothing to alert about."""
    return [one for one in _desk["trades"] if one.get("exit") is None]


def desk_state():
    with _desk_lock:
        return {"trades": [dict(one) for one in _desk["trades"]],
                "alerts": dict(_desk["alerts"]),
                "fired": dict(_desk.get("fired") or {}),
                "watching": len(open_trades()),
                "checked": _desk.get("checked"),
                "sent": _desk.get("sent"),
                "channel": notify_channel(),
                **mt5_feed()}


def public_alerts():
    """The watcher's own state, for a bar that wants it without the whole ledger."""
    state = desk_state()
    state.pop("trades")
    alerts = state.pop("alerts")
    return {**state, "on": alerts["on"], "trigger": alerts["trigger"],
            "ceiling": alerts.get("ceiling", ALERT_CEILING)}


def desk_do(body):
    """One door for the ledger: record an operation, drop one, or set the watcher."""
    op = body.get("op")
    error = None
    with _desk_lock:
        if op == "save":
            trade = clean_trade(body.get("trade"))
            if trade:
                rest = [one for one in _desk["trades"] if one["id"] != trade["id"]]
                _desk["trades"] = (rest + [trade])[-MAX_TRADES:]
                if trade.get("exit") is None:  # reopened, so it is worth an alert again
                    _desk["fired"].pop(trade["id"], None)
            else:
                error = "operacao incompleta"
        elif op == "drop":
            gone = str(body.get("id") or "")
            _desk["trades"] = [one for one in _desk["trades"] if one["id"] != gone]
            _desk["fired"].pop(gone, None)
        elif op == "import":
            # What a browser was still holding from before the ledger moved here.
            known = {one["id"] for one in _desk["trades"]}
            arriving = [one for one in map(clean_trade, body.get("trades") or [])
                        if one and one["id"] not in known]
            _desk["trades"] = (_desk["trades"] + arriving)[-MAX_TRADES:]
        elif op == "alerts":
            _desk["alerts"] = {"on": bool(body.get("on")),
                               "trigger": float(body.get("trigger") or ALERT_TRIGGER),
                               "ceiling": float(body.get("ceiling") or ALERT_CEILING)}
        else:
            error = f"operacao desconhecida: {op}"
        if not error:
            _desk["at"] = time.time()
            save_desk()
    return {**desk_state(), **({"error": error} if error else {})}


def notify_config():
    return _read_json(NOTIFY_FILE, {})


def notify_channel():
    """What a fired alert would go out on, so the page can say it before one fires."""
    config = notify_config()
    provider = config.get("provider")
    if provider == "callmebot" and config.get("phone") and config.get("apikey"):
        return "WhatsApp (CallMeBot)"
    if provider == "twilio" and config.get("sid") and config.get("token") and config.get("phone"):
        return "WhatsApp (Twilio)"
    if provider == "webhook" and config.get("url"):
        return "webhook"
    return None


def notify(text):
    """Sends the message and answers with what happened, for the page to show."""
    print(f"[alerta] {text}", flush=True)
    config = notify_config()
    provider = config.get("provider")
    if not notify_channel():  # a half-filled file is no better than no file
        return {"ok": False, "error": "notify.json incompleto: falta telefone ou apikey"}
    try:
        if provider == "callmebot":
            query = urllib.parse.urlencode({"phone": config["phone"], "text": text,
                                            "apikey": config["apikey"]})
            with urllib.request.urlopen(asking(f"{CALLMEBOT_URL}?{query}"), timeout=TIMEOUT):
                return {"ok": True, "channel": "WhatsApp (CallMeBot)"}
        if provider == "twilio":
            form = urllib.parse.urlencode({
                "From": f"whatsapp:{config.get('from', TWILIO_SANDBOX)}",
                "To": f"whatsapp:{config['phone']}",
                "Body": text,
            }).encode("utf-8")
            credentials = base64.b64encode(
                f"{config['sid']}:{config['token']}".encode("utf-8")).decode("ascii")
            request = urllib.request.Request(
                TWILIO_URL.format(sid=config["sid"]), data=form,
                headers={"User-Agent": USER_AGENT,
                         "Content-Type": "application/x-www-form-urlencoded",
                         "Authorization": f"Basic {credentials}"})
            with urllib.request.urlopen(request, timeout=TIMEOUT):
                return {"ok": True, "channel": "WhatsApp (Twilio)"}
        if provider == "webhook":
            payload = json.dumps({**config.get("body", {}), "text": text}).encode("utf-8")
            request = urllib.request.Request(
                config["url"], data=payload,
                headers={"User-Agent": USER_AGENT, "Content-Type": "application/json",
                         **config.get("headers", {})})
            with urllib.request.urlopen(request, timeout=TIMEOUT):
                return {"ok": True, "channel": "webhook"}
    except (urllib.error.URLError, KeyError, ValueError, TimeoutError) as error:
        return {"ok": False, "error": str(error)}
    return {"ok": False, "error": "notify.json ausente ou sem provider"}


def real(value):
    return "R$ " + f"{value:,.2f}".replace(",", "@").replace(".", ",").replace("@", ".")


def comma(value, places=2):
    return f"{value:.{places}f}".replace(".", ",")


def day(stamp):
    return "/".join(reversed(stamp.split("-")))


# What is worth interrupting someone for. A sold put reaches four moments like that and
# they are different events: the premium has been earned and can be bought back, the result
# has run against the operation, the strike stopped being comfortably far, or the share
# actually reached it. Each fires once per position, so a share hovering around its strike
# says so once instead of every minute for a week.
ALERT_HEADLINES = {
    "gain": lambda position, read: (
        f"{position['series']} bateu {read['captured'] * 100:.0f}% do prêmio."),
    "loss": lambda position, read: (
        f"{position['series']} corre {abs(read['captured']) * 100:.0f}% do prêmio contra."),
    "delta": lambda position, read: (
        f"{position['series']} está com delta {comma(abs(read['delta']))}: pelo modelo, "
        f"{abs(read['delta']) * 100:.0f}% de chance de exercício."),
    "strike": lambda position, read: (
        f"{position['ticker']} tocou o strike de {comma(read['strike'])}."),
}


def alert_text(kind, position, read):
    side = "Venda" if position["side"] == "sell" else "Compra"
    return (
        f"{ALERT_HEADLINES[kind](position, read)}\n"
        f"{side} de {position['qty']} a {comma(position['premium'])} · "
        f"série {'cotada' if read['quoted'] else 'estimada'} em {comma(read['value'])} com "
        f"{position['ticker']} a {comma(read['spot'])}.\n"
        f"Resultado aberto {real(read['moved'] * position['qty'])} sobre "
        f"{real(position['premium'] * position['qty'])} de prêmio. "
        f"Vence em {day(position['expiry'])}, {read['left']} dias úteis.")


def read_position(position, spot, rate, now):
    """One repricing that every trigger then reads. Four triggers pricing the same position
    four times would be slower and, worse, could disagree with each other inside one pass."""
    left = workdays(now, position.get("expiry"))
    series = position.get("series")
    mark = marks([series]).get(series) if series else None
    # A quoted option beats a modelled one: the model only exists because B3 publishes
    # the book once a day, and a terminal feeding the series makes that moot.
    quoted = bool(mark and not mark.get("stale"))
    strike = float(position["strike"])
    vol = position.get("vol") or chain_vol(position, spot, rate, left) or 0
    value = mark["price"] if quoted else put_price(spot, strike, rate, vol, left / YEAR)
    premium = float(position["premium"])
    moved = (premium - value) if position["side"] == "sell" else (value - premium)
    return {"left": left, "quoted": quoted, "strike": strike, "spot": spot, "value": value,
            "moved": moved, "captured": moved / premium,
            "delta": put_delta(spot, strike, rate, vol, left / YEAR)}


def alerts_due(position, read, trigger, ceiling):
    """Which of those moments this reading has reached."""
    selling = position["side"] == "sell"
    due = []
    if read["captured"] >= trigger:
        due.append("gain")
    if read["captured"] <= -ALERT_STOP["sell" if selling else "buy"]:
        due.append("loss")
    # The last two only say something to the side that is short the strike. For whoever
    # bought the put, a fat delta and a share at the strike are the operation working, and
    # that is what the profit alert is for.
    if selling and abs(read["delta"]) >= ceiling:
        due.append("delta")
    if selling and read["spot"] <= read["strike"]:
        due.append("strike")
    return due


def check_alerts():
    """Reprices every watched position at the live share price and says the ones that hit."""
    with _desk_lock:
        on = _desk["alerts"].get("on")
        trigger = float(_desk["alerts"].get("trigger") or ALERT_TRIGGER)
        ceiling = float(_desk["alerts"].get("ceiling") or ALERT_CEILING)
        positions = [dict(one) for one in open_trades()]
        fired = {key: dict(value) for key, value in (_desk.get("fired") or {}).items()}
    if not on or not positions:
        return

    rate = cached("rates", RATE_TTL, "cdi", fetch_rate).get("rate") or 0
    now = today_iso()
    for position in positions:
        already = fired.get(position["id"]) or {}
        premium = float(position.get("premium") or 0)
        if premium <= 0:
            continue
        quote = cached("live", LIVE_TTL, position["ticker"], fetch_live, save=False)
        spot = ((mt5_quotes([position["ticker"]]).get(position["ticker"]) or {}).get("price")
                or quote.get("price"))
        if not spot:
            continue
        read = read_position(position, spot, rate, now)
        for kind in alerts_due(position, read, trigger, ceiling):
            if kind in already:
                continue
            sent = notify(alert_text(kind, position, read))
            with _desk_lock:
                _desk["fired"].setdefault(position["id"], {})[kind] = {
                    "at": time.time(), "kind": kind,
                    "captured": round(read["captured"], 4),
                    "value": round(read["value"], 4),
                    "delta": round(read["delta"], 4), "spot": spot, **sent}
                _desk["sent"] = time.time()
                save_desk()

    with _desk_lock:
        _desk["checked"] = time.time()
        save_desk()


def watch_positions():
    """One tick a minute, forever: an alert is only useful while nobody is looking."""
    while True:
        time.sleep(ALERT_TICK)
        try:
            check_alerts()
        except Exception as error:  # a watcher that dies stops watching, and quietly
            print(f"[alerta] falhou: {error}", flush=True)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.startswith("/api/quotes"):
            with ThreadPoolExecutor(max_workers=8) as pool:
                tickers = self.tickers()
                self.send_json(dict(zip(tickers, pool.map(describe, tickers))))
            return
        if self.path.startswith("/api/funds"):
            self.send_json(fundamentals(self.tickers()))
            return
        if self.path.startswith("/api/crypto"):
            pairs = self.tickers()
            with ThreadPoolExecutor(max_workers=8) as pool:
                prices = pool.map(lambda p: cached("coins", SPOT_TTL, p, fetch_coin), pairs)
                self.send_json(dict(zip(pairs, prices)))
            return
        if self.path.startswith("/api/options"):
            # One file answers for every ticker, so the download happens once either way.
            self.send_json({ticker: cached("options", OPTIONS_TTL, ticker, fetch_options)
                            for ticker in self.tickers()})
            return
        if self.path.startswith("/api/live"):
            tickers = self.tickers()
            with ThreadPoolExecutor(max_workers=8) as pool:
                prices = dict(zip(tickers, pool.map(
                    lambda t: cached("live", LIVE_TTL, t, fetch_live, save=False), tickers)))
            self.send_json(live_prices(tickers, prices))
            return
        if self.path.startswith("/api/marks"):
            asked = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            codes = [c.strip().upper()
                     for c in (asked.get("series") or [""])[0].split(",") if c.strip()]
            self.send_json({"marks": marks(codes), **mt5_feed()})
            return
        if self.path.startswith("/api/ivrank"):
            self.send_json(iv_rank(self.tickers()))
            return
        if self.path.startswith("/api/alerts"):
            self.send_json(public_alerts())
            return
        if self.path.startswith("/api/trades"):
            self.send_json(desk_state())
            return
        if self.path.startswith("/api/stocks"):
            tickers = self.tickers()
            with ThreadPoolExecutor(max_workers=6) as pool:
                figures = pool.map(lambda t: cached("stocks", STOCK_TTL, t, fetch_stock), tickers)
                self.send_json(dict(zip(tickers, figures)))
            return
        super().do_GET()

    def do_POST(self):
        if not self.path.startswith("/api/trades"):
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, TypeError):
            self.send_error(400)
            return
        self.send_json(desk_do(body))

    def tickers(self):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        asked = [t.strip().upper() for t in query.get("tickers", [""])[0].split(",") if t.strip()]
        return list(dict.fromkeys(asked))[:120]

    def send_json(self, payload):
        body = json.dumps(payload).encode("utf-8")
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
        if self.path.startswith("/api/") or self.path.endswith((".html", "/")):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    _load_cache()
    threading.Thread(target=watch_positions, daemon=True).start()
    print(f"http://localhost:{port}")
    kept = len(_desk["trades"])
    print(f"mesa: {kept} {'operacao' if kept == 1 else 'operacoes'} em {TRADES_FILE.name}")
    channel = notify_channel()
    print(f"alertas: {channel}" if channel
          else "alertas: sem notify.json, as mensagens ficam neste terminal")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
