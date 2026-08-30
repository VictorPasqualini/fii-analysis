# fii-analysis

A single-page tool that turns brokerage account statements (PDF) into a dividend
report for Brazilian REITs (FIIs) and stocks.

Statements are parsed in the browser with pdf.js and never leave the machine. The
only outbound traffic is the ticker list, sent by a small local proxy to a public
quote API so prices and monthly closes can be filled in automatically. No build
step, no database, no API key.

## What it shows

Per asset:

- Income per share for every month, and the yield that month, measured against the
  closing price of that same month
- Current price, and how much it moved since the first month in the data
- Average yield, annualised yield, and how many months of income pay the position back
- Change against the previous month and against the first payment
- Payment status: up to date, skipped a month, late, or stopped paying
- First payment month, and any change in the share count between two payments,
  shown as a `+32` / `-10` chip on the position
- Estimated average purchase price, which adds gain since purchase, total return
  including income, and yield on cost; it can be overridden by hand per asset

Per month (matrix view): every ticker against every month in the period, with the
months a fund skipped marked explicitly, totals per month for the whole portfolio,
the change against the previous month and against the start, and a row with the net
cash of the brokerage notes settled in each month.

Portfolio cards: income received, monthly average and median, current month against
the previous one, yield on the current position, and price appreciation since the
start of the period.

## Usage

Put the statements in `pdfs/` and start the server:

```
python serve.py
```

Open <http://localhost:8000>. Everything in `pdfs/` is read on load; files can also
be dropped on the page or picked with **Adicionar extrato**.

`serve.py` serves the page and exposes `/api/quotes?tickers=A,B,C`, which fetches
the current price and 5 years of monthly closes per ticker, caching responses in
`.cache/` for 30 minutes. Plain `python -m http.server` also works, but without
prices every yield column stays empty.

Parsed entries stay in `localStorage`, so statements from different periods can be
added over time to build a longer history. Duplicates are detected by content and
skipped, so re-reading the same statement is harmless. **Limpar** wipes the stored
entries.

## Adding support for other statement formats

Parsing is table-driven. Each line of the PDF is reduced to
`date date description value balance`, then matched against the rules in
[app.js](app.js):

```js
const RULES = [
  { match: /RENDIMENTOS?\s+DE\s+CLIENTES/i, kind: 'Rendimento' },
  { match: /DIVIDENDOS?\s+DE\s+CLIENTES/i, kind: 'Dividendo' },
  { match: /JUROS\s+S\/\s*CAPITAL/i, kind: 'JCP' },
  { match: /PROVENTOS?/i, kind: 'Provento' },
];
```

Add a rule to support a new wording or a new broker. Ticker and share count are
extracted generically (`XXXX11` pattern and `S/ <n>`), so a new format usually
needs nothing more than a new rule.

Tickers ending in `11` are classified as FIIs, everything else as stocks; the tabs
filter between them.

## Positions, buys and sells

An account statement records cash, not custody: trades settle as a single aggregated
line per brokerage note (`OPERAÇÕES EM BOLSA ... NOTA Nº`), carrying neither a ticker
nor a quantity. Exact purchase and sale dates per asset therefore cannot be recovered
from this document alone. What the report derives instead:

- **Position changes.** Every payment line states the share count it was paid on, so a
  difference between two consecutive payments bounds the trade: a fund paid on 2 shares
  in July and on 34 in August gained 32 shares between those two months.
- **First payment.** An asset appearing for the first time usually means a recent buy,
  and an asset that stops paying may have been sold rather than have suspended payments.
- **Net trade cash per month**, from the brokerage notes, in the monthly matrix.
- **An average purchase price**, estimated from the two above: the opening position is
  priced at the close of the month before the first payment, and every later increase at
  the average close of the window it happened in. Sales leave the unit cost alone, as in
  average-cost accounting. That estimate drives gain since purchase, total return with
  income, and yield on cost, and can be overridden per asset in the expanded row.

Exact per-ticker buy and sell dates require a different document — a brokerage note
(*nota de corretagem*) or a B3 custody movement report. Both would be parsed by adding
a rule, as described above.

## Limitations

- Share counts come from the payment lines themselves, so an asset only appears
  once it has paid something.
- The purchase price is an estimate, not a fact: a position bought before the first
  statement is priced at the close of that month, and a trade inside the period is priced
  at the average close of a two-month window, not at the price actually paid, which the
  document does not carry. Fees are not included either.
- Trades are aggregated per brokerage note, so buys and sells are bounded to a month
  window rather than dated, and are not attributed to a ticker.
- Quotes come from a public endpoint with no contract behind it. A ticker it does
  not know simply shows no price.

## Files

- [index.html](index.html) — page structure
- [style.css](style.css) — styling
- [app.js](app.js) — PDF parsing, metrics, rendering
- [serve.py](serve.py) — static server and quote proxy
- `pdfs/` — local folder for statements, ignored by git

## License

MIT — see [LICENSE](LICENSE).
