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
- Current price against the estimated average purchase price
- Average yield, annualised yield, and how many months of income pay the position back
- Yield against the previous month that paid and against the first one, in percentage
  points, so a month that paid more on a dearer share does not read as an improvement
- Payment status: up to date, skipped a month, late, or stopped paying
- A rating (see below) with the numbers behind it
- First payment month, and any change in the share count between two payments,
  stated in the expanded row
- Estimated average purchase price, which adds gain since purchase, total return
  including income, and yield on cost; it can be overridden by hand per asset
- The fund type (see below), sortable, so paper, brick, agribusiness and fund-of-funds
  positions can be read apart

Per month (matrix view): every ticker against every month in the period, with the
months a fund skipped marked explicitly, totals per month for the whole portfolio, the
yield change against the previous month and against the start, and a row with the net
cash of the brokerage notes settled in each month.

Portfolio cards: income received, monthly average and median, current month against the
previous one, yield on the current position, the amount put in at the estimated purchase
prices, what the position is worth against that, and the same figure with the income
added.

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

## The rating

Each asset gets a score from 0 to 100 and one of four labels — *Reforçar*, *Manter*,
*Observar*, *Evitar* — built only from what the statement and the closes contain:

| Component | Weight (REIT / stock) | Measures |
| --- | --- | --- |
| Regularity | 35% / — | months paid, skips, months since the last payment |
| Income | 30% / 45% | average monthly yield |
| Trend | 20% / 25% | last payment per share against the average of the earlier ones |
| Entry | 15% / 30% | price change since the first month in the data |

Income and entry are scored half against a fixed band and half against the rest of the
portfolio. The band alone flattens the ranking — Brazilian REITs cluster around 1% a
month, and a market-wide drop makes every entry look cheap — while a pure ranking would
always crown someone no matter how weak the whole set is. Regularity only counts for
REITs; a stock paying twice a year is not misbehaving, so its weight moves to income.

Two corrections apply after the weighted sum: a yield far above the pack costs 10 points,
because it is usually capital coming back rather than income, and an asset that is late or
has stopped paying is capped at 45. Fewer than three priced payments produces no score at
all.

The rating reads an income stream, not a company. Nothing in a bank statement describes
vacancy, leverage, debt, contract duration or results, and a few months of history is a
small sample. It ranks what is in the data; it is not investment advice.

## Fund type

Brazilian REITs are usually grouped by what they hold: *Papel* (credit — CRIs and
similar), *Tijolo* (buildings), *Agro* (agribusiness receivables), *FoF* (funds of
funds) and *Híbrido* (a mix). A statement carries none of that, so the type is inferred
from the fund's registered name, which the quote proxy returns alongside the price, and
from the coarse industry that endpoint reports:

```js
const SEGMENTS = [
  { type: 'FoF', match: /\bFOF|FOFII|FUNDOS? DE FUNDOS|FDO DE FDOS/i },
  { type: 'Agro', match: /FIAGRO|\bAGRO|AGR[ÍI]COLA|TERRA[SX]/i },
  ...
];
```

Names are matched in order, industry only when no name rule hits, and anything still
unmatched stays blank rather than guessed — a name like *Iridium* or *Hectare* says
nothing about the portfolio behind it. Two escape hatches: add a rule for wording that
repeats across funds, or write the exceptions into `types.json` in the project root
(`{"ABCD11": "Papel"}`, ignored by git), which overrides everything else. Stocks are
labelled *Ação* and skip the classification entirely.

## Positions, buys and sells

An account statement records cash, not custody: trades settle as a single aggregated
line per brokerage note (`OPERAÇÕES EM BOLSA ... NOTA Nº`), carrying neither a ticker
nor a quantity. Exact purchase and sale dates per asset therefore cannot be recovered
from this document alone. What the report derives instead:

- **Position changes.** Every payment line states the share count it was paid on, so a
  difference between two consecutive payments bounds the trade: a fund paid on 2 shares
  in July and on 34 in August gained 32 shares between those two months. The share count
  per month is in the expanded row, and the window is stated there in words.
- **First payment.** An asset appearing for the first time usually means a recent buy,
  and an asset that stops paying may have been sold rather than have suspended payments.
- **Net trade cash per month**, from the brokerage notes, in the monthly matrix.
- **An average purchase price**, estimated from the two above: the opening position is
  priced at the close of the month before the first payment, and every later increase at
  the average close of the window it happened in. Sales leave the unit cost alone, as in
  average-cost accounting. That estimate drives gain since purchase, total return with
  income, and yield on cost, and can be overridden per asset in the expanded row.

A sale is the blind spot: the payments simply end, and the document never says whether
the fund suspended them or the position was closed. Marking **Posição vendida** in the
expanded row settles it — the asset drops out of the alerts, out of the current position
and out of the rating, keeping the income it paid while it was held. The list is stored in
the browser, and an optional `sold.json` in the project root (a JSON array of tickers,
ignored by git like the statements) seeds it on load.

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
  not know simply shows no price, and no name to classify it by either.
- The fund type is read off a name, not off a portfolio report, so a fund whose name
  does not describe what it holds needs an entry in `types.json`.

## Files

- [index.html](index.html) — page structure
- [style.css](style.css) — styling
- [app.js](app.js) — PDF parsing, metrics, rendering
- [serve.py](serve.py) — static server and quote proxy
- `pdfs/` — local folder for statements, ignored by git
- `sold.json` — optional list of closed positions, ignored by git
- `types.json` — optional per-ticker fund type overrides, ignored by git

## License

MIT — see [LICENSE](LICENSE).
