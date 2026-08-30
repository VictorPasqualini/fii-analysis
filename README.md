# fii-analysis

A single-page, dependency-free tool that turns brokerage account statements (PDF)
into a dividend/income report for Brazilian REITs (FIIs) and stocks.

Everything runs locally in the browser: the PDF is parsed client-side with pdf.js
and never leaves the machine. No backend, no build step, no upload.

## What it shows

For every ticker found in the statements:

- Total income received over the loaded period
- Shares held (taken from the statement line itself)
- Income per share for each month
- Monthly dividend yield (income per share / share price)
- Average dividend yield across the loaded months
- Payment status: up to date, late, or stopped paying
- Month-by-month history chart per ticker

Portfolio-level cards: total received, monthly average, last-month income,
portfolio yield for the last month, and how many tickers need attention.

Share prices are not part of a statement, so the price column is a manual input.
It is stored in the browser and used to compute the yields.

## Usage

Put the statements in `pdfs/` and serve the folder:

```
python -m http.server 8000
```

Open <http://localhost:8000>. Everything in `pdfs/` is read on load through the
directory index; files can also be dropped on the page or picked with
**Adicionar extrato**.

Parsed entries are kept in `localStorage`, so statements from different periods can
be added over time to build a longer history. Duplicates are detected by content and
skipped, so re-reading the same statement is harmless. **Limpar** wipes the stored
data.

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

## Files

- [index.html](index.html) — page structure
- [style.css](style.css) — styling
- [app.js](app.js) — PDF parsing, metrics, rendering
- `pdfs/` — local folder for statements, ignored by git

## License

MIT — see [LICENSE](LICENSE).
