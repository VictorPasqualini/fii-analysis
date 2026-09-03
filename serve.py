"""Serves the page, proxies quotes and reads the CVM monthly filings.

Browsers cannot call either source directly (no CORS headers), so the static
server doubles as a thin proxy. /api/quotes?tickers=A,B,C answers with the current
price, the monthly closes used to price each payment and the dividends the quote API
knows about; /api/funds?tickers=A,B,C answers with net assets, book value per share,
shareholders and what each fund holds, taken from the monthly reports every Brazilian
REIT files with the CVM; /api/stocks?tickers=A,B,C answers with the sector and the
figures behind a company, which no fund filing covers; /api/crypto?tickers=BTCUSDT
answers with the spot price of a trading pair, asked of the exchange that priced it.

    python serve.py [port]
"""

import csv
import http.cookiejar
import io
import json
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
               "?modules=assetProfile,summaryDetail,defaultKeyStatistics,financialData&crumb={crumb}")
COOKIE_URL = "https://fc.yahoo.com"
CRUMB_URL = "https://query1.finance.yahoo.com/v1/test/getcrumb"
STOCK_TTL = 24 * 60 * 60  # balance sheets are quarterly; a day is fresh enough
FII_URL = "https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_{year}.zip"
FIAGRO_URL = "https://dados.cvm.gov.br/dados/FIAGRO/DOC/INF_MENSAL/DADOS/inf_mensal_fiagro_{month}.zip"
FUNDS_TTL = 7 * 24 * 60 * 60  # the filings are monthly, and late
SPOT_URL = "https://api.binance.com/api/v3/ticker/price?symbol={pair}"
SPOT_TTL = 30 * 60  # a spot price ages like any other quote
TIMEOUT = 15

_lock = threading.Lock()
_stores = {"quotes": {}, "profiles": {}, "funds": {}, "stocks": {}, "coins": {}}
_session_lock = threading.Lock()
_session = None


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


def asking(url):
    return urllib.request.Request(url, headers={"User-Agent": USER_AGENT})


def get_json(url):
    with urllib.request.urlopen(asking(url), timeout=TIMEOUT) as response:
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
        if self.path.startswith("/api/stocks"):
            tickers = self.tickers()
            with ThreadPoolExecutor(max_workers=6) as pool:
                figures = pool.map(lambda t: cached("stocks", STOCK_TTL, t, fetch_stock), tickers)
                self.send_json(dict(zip(tickers, figures)))
            return
        super().do_GET()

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
    print(f"http://localhost:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
