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
- Optional average purchase price, which adds gain since purchase, total return
  including income, and yield on cost

Per month (matrix view): every ticker against every month in the period, with the
months a fund skipped marked explicitly, totals per month for the whole portfolio,
and the change against the previous month and against the start.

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

## Limitations

- Share counts come from the payment lines themselves, so an asset only appears
  once it has paid something.
- Purchase price is not part of a statement; it is the one number entered by hand,
  and only affects the gain-since-purchase figures.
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
