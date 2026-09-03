"""Serves the page, proxies quotes and reads the CVM monthly filings.

Browsers cannot call either source directly (no CORS headers), so the static
server doubles as a thin proxy. /api/quotes?tickers=A,B,C answers with the current
price plus the monthly closes used to price each payment; /api/funds?tickers=A,B,C
answers with net assets, book value per share, shareholders and what each fund
holds, taken from the monthly reports every Brazilian REIT files with the CVM.

    python serve.py [port]
"""

import csv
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
CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=5y&interval=1mo"
SEARCH_URL = "https://query2.finance.yahoo.com/v1/finance/search?q={symbol}&quotesCount=1&newsCount=0"
FII_URL = "https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_{year}.zip"
FIAGRO_URL = "https://dados.cvm.gov.br/dados/FIAGRO/DOC/INF_MENSAL/DADOS/inf_mensal_fiagro_{month}.zip"
FUNDS_TTL = 7 * 24 * 60 * 60  # the filings are monthly, and late
TIMEOUT = 15

_lock = threading.Lock()
_stores = {"quotes": {}, "profiles": {}, "funds": {}}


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


# ------------------------------------------------------------------ CVM filings

def download(url):
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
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


def share_out(buckets):
    """What the fund holds, as fractions. Cash and receivables are left out: every
    fund carries them, so they say nothing about the strategy."""
    total = sum(buckets.values())
    if total <= 0:
        return None
    return {name: round(value / total, 4) for name, value in buckets.items()}


REAL_ESTATE = ("Terrenos", "Imoveis_Renda_Acabados", "Imoveis_Renda_Construcao",
               "Imoveis_Venda_Acabados", "Imoveis_Venda_Construcao", "Outros_Direitos_Reais",
               "Acoes_Sociedades_Atividades_FII", "Cotas_Sociedades_Atividades_FII")
PAPER = ("CRI", "CRI_CRA", "Letras_Hipotecarias", "LCI", "LCI_LCA", "LIG", "CEPAC",
         "Debentures", "Cedulas_Debentures", "Notas_Promissorias",
         "Certificados_Deposito_Valores_Mobiliarios")
SHARES_OF_FUNDS = ("FII", "FDIC", "Fundo_Acoes", "FIP")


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

    general = newest_by(read_table(archive, f"inf_mensal_fii_geral_{attempt}.csv"), "Codigo_ISIN")
    extra = newest_by(read_table(archive, f"inf_mensal_fii_complemento_{attempt}.csv"), "CNPJ_Fundo_Classe")
    sheet = newest_by(read_table(archive, f"inf_mensal_fii_ativo_passivo_{attempt}.csv"), "CNPJ_Fundo_Classe")

    for isin, row in general.items():
        code = isin[2:6]
        if len(code) != 4 or not code.isalpha():
            continue
        cnpj = row["CNPJ_Fundo_Classe"]
        complement = extra.get(cnpj, {})
        assets = sheet.get(cnpj)
        index[code] = {
            "name": row["Nome_Fundo_Classe"],
            "cnpj": cnpj,
            "month": (complement.get("Data_Referencia") or row["Data_Referencia"])[:7],
            "netWorth": number(complement, "Patrimonio_Liquido") or None,
            "bookValue": number(complement, "Valor_Patrimonial_Cotas") or None,
            "holders": int(number(complement, "Total_Numero_Cotistas")) or None,
            "holds": assets and share_out({
                "imoveis": number(assets, *REAL_ESTATE) or number(assets, "Direitos_Bens_Imoveis"),
                "papel": number(assets, *PAPER),
                "fundos": number(assets, *SHARES_OF_FUNDS),
            }),
        }


def read_fiagro(index):
    """Agribusiness funds file the same report in a dataset of their own, monthly."""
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
            index[code] = {
                "name": row["Nome_Classe"],
                "cnpj": row["CNPJ_Classe"],
                "month": row["Data_Referencia"][:7],
                "netWorth": number(row, "Patrimonio_Liquido") or None,
                "bookValue": number(row, "Valor_Patrimonial_Cotas") or None,
                "holders": int(number(row, "Numero_Cotistas")) or None,
                "holds": share_out({
                    "imoveis": number(row, "Imoveis_Rurais", "Participacoes_Societarias"),
                    "papel": number(row, "Titulos_Securitizacao", "Valor_Titulos_Credito",
                                    "Titulos_Divida_Corporativa", "Demais_Direitos_Creditorios"),
                    "fundos": number(row, "FII", "FIAGRO", "FIDC", "FIP", "FIIM"),
                }),
            }
        return


def build_funds(_):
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


def by_name(catalog, name):
    """A renamed fund keeps filing under its old ISIN, so the join misses it; the name
    still lands. Only an unambiguous winner counts, or a sibling fund would answer."""
    asked = words(name or "")
    if not asked:
        return None
    ranked = sorted((len(asked & other) / len(asked | other), position)
                    for position, (other, _) in enumerate(catalog))
    (best, position), (runner_up, _) = ranked[-1], ranked[-2]
    return catalog[position][1] if best >= 0.5 and best > runner_up else None


def fundamentals(tickers):
    """Ticker to filing, joined on the ISIN: MXRF11 files under BRMXRFCTF008."""
    index = cached("funds", FUNDS_TTL, "index", build_funds)
    if "error" in index:
        return {ticker: {} for ticker in tickers}

    found = {ticker: index.get(ticker[:4].upper(), {}) for ticker in tickers}
    missing = [ticker for ticker, filing in found.items() if not filing]
    if missing and len(index) > 1:
        catalog = [(words(filing["name"]), filing) for filing in index.values()]
        for ticker in missing:
            profile = cached("profiles", PROFILE_TTL, ticker, fetch_profile)
            found[ticker] = by_name(catalog, profile.get("name")) or {}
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
