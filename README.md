# fii-analysis

A single-page tool that turns brokerage account statements (PDF) into a dividend
report for Brazilian REITs (FIIs) and stocks.

Statements are parsed in the browser with pdf.js and never leave the machine. The
only outbound traffic is the ticker list, sent by a small local proxy to a public
quote API so prices and monthly closes can be filled in automatically, and to the
Brazilian securities regulator's open data, for the monthly report every fund files.
No build step, no database, no API key.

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
- Net assets, book value per share, price to book, and the number of shareholders, as
  filed with the regulator
- What the fund declares it actually holds, broken down by asset class — CRIs, LCIs and
  LIGs, debentures, agribusiness receivables, property, stakes in companies, shares of
  other funds, FIDC and FIP shares, stocks — plus the balance-sheet risks that follow
  from it: debt against net assets, the share sitting in construction and land, overdue
  receivables, share amortisation, and the drift of book value per share across the
  months the fund has filed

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
be dropped on the page or picked with **Adicionar extrato**. The page is dark, and says
so through `color-scheme`, so scrollbars and native controls follow.

`serve.py` serves the page and exposes two endpoints, both caching to `.cache/`:
`/api/quotes?tickers=A,B,C` fetches the current price and 5 years of monthly closes
per ticker (30 minutes), and `/api/funds?tickers=A,B,C` answers with the filings
described below (7 days, as the reports are monthly). Plain `python -m http.server`
also works, but without prices every yield column stays empty.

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
| Regularity | 30% / — | months paid, skips, months since the last payment |
| Income | 25% / 45% | average monthly yield |
| Trend | 17% / 25% | last payment per share against the average of the earlier ones |
| Entry | 13% / 30% | price change since the first month in the data |
| Size | 15% / — | net assets filed with the regulator, on a log scale |

Income and entry are scored half against a fixed band and half against the rest of the
portfolio. The band alone flattens the ranking — Brazilian REITs cluster around 1% a
month, and a market-wide drop makes every entry look cheap — while a pure ranking would
always crown someone no matter how weak the whole set is. Regularity only counts for
REITs; a stock paying twice a year is not misbehaving, so its weight moves to income.

A component with nothing behind it — no filing for the fund, no payment schedule to keep —
hands its weight to the others instead of scoring zero, so a missing report lowers
confidence in the score without lowering the score itself.

Corrections apply after the weighted sum. A yield far above the pack costs 10 points,
because it is usually capital coming back rather than income. An asset that is late or has
stopped paying is capped at 45. A fund with less than R$ 100 million in net assets is
capped at 65: a single default, vacancy or lawsuit moves a fund that size, its shares
trade thinly, and its fixed costs are divided among fewer of them. A fund trading below
70% of its book value is capped at 65 as well — the price is the market disagreeing with
the portfolio the fund reported, and that disagreement is usually about credit. Fewer than
three priced payments produces no score at all.

Then the balance sheet is read for risk, because what a fund holds is what can go wrong
with it: a loan defaults, a building empties, an unfinished one has no tenant yet. Each
threshold crossed costs points and states itself in plain words on the row:

| Signal | Threshold | Cost |
| --- | --- | --- |
| Private credit concentration | 70% of the portfolio lent out | 5 |
| Book value per share shrinking | −3% a year or worse | up to 12, proportional |
| Overdue receivables | 5% of the paper past due | 8 |
| Debt | obligations at 25% of net assets | 6 |
| Construction and land | 25% of what is invested | 4 |

Two more are stated without a penalty, because they describe the shape of the fund rather
than a fault in it: shares amortised during the filed months, which means part of what
arrived was capital coming back, and a portfolio held mostly through other funds, where
there is a fee under the fee and the risk belongs to whoever is underneath.

Book value per share is the slowest of these to lie. A fund distributing more than it
earns, or carrying loans it has not yet written down, shows it there months before the
price catches up — so the drift is annualised from the filed months and charged in
proportion, not as a flat mark.

The rating reads an income stream, the size of the fund behind it and the risks its own
balance sheet declares — not a company. Nothing in a bank statement or a monthly filing
describes vacancy, contract duration or the quality of a specific loan, and a few months
of history is a small sample. It ranks what is in the data; it is not investment advice.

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

## Fund size and balance sheet

Every Brazilian REIT files a monthly report with the CVM, the securities regulator, and
those reports are published as open data. `/api/funds` downloads two of those datasets —
the yearly REIT archive and the monthly agribusiness one — and returns, per fund, net
assets, book value per share, the number of shareholders, the portfolio broken down by
asset class, obligations against net assets, the share in construction and land, and the
trend of book value per share across every month the fund has filed. The agribusiness
dataset is the only one that ages its receivables, so overdue paper is reported for those
funds alone.

The breakdown is read from the balance sheet and normalised into shares of itself. Cash
and receivables are left out of that total: every fund carries them, so they say nothing
about the strategy. Funds that do not itemise their buildings report a single parent line
instead, which is used when the detailed ones are empty.

Filings carry no ticker, so they are joined on the ISIN: MXRF11 files under
`BRMXRFCTF008`, and characters three to six are the ticker's root. That root is not unique
— a fund that changed its name keeps the code on file, and the next fund to use it files
under the same one — so every filing under a root is kept and the fund's registered name,
which the quote endpoint returns, decides between them. A filing is accepted only when a
single candidate wins clearly, because families of near-identically named funds are the
norm here; an ambiguous root is left unmatched rather than labelled wrongly. A fund matched
by neither simply has no filing, and its size and balance sheet drop out of the rating.

The declared mix is shown and rated, but it does not set the fund type. A REIT that owns
its buildings through wholly-owned subsidiary funds reports them as shares of funds, not as
property, so the balance sheet would label several brick funds as funds of funds.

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
- Filings are monthly and published with a lag of weeks, so net assets and book value
  describe a month that has already closed, against a price from today.
- Book value is what the fund reports its assets to be worth. A credit fund that has not
  yet written down a defaulted loan reports it at face value, which is exactly the case
  where price to book looks most attractive.
- The asset classes are the ones the balance sheet has fields for, and a fund answering
  in the wrong field is reported in the wrong class. The shares are of the declared
  portfolio, so a fund holding assets through subsidiary structures shows those
  structures, not what is inside them.
- Book value per share needs at least three filed months before a trend is computed, and
  it moves for reasons other than the portfolio: an amortisation lowers it by design.
  Amortisation is stated on the row for that reason.
- Administration fees are filed as a percentage on incomparable bases across funds, so
  they are deliberately left out rather than shown side by side.

## Files

- [index.html](index.html) — page structure
- [style.css](style.css) — styling
- [app.js](app.js) — PDF parsing, metrics, rendering
- [serve.py](serve.py) — static server, quote proxy and regulator filings
- `pdfs/` — local folder for statements, ignored by git
- `sold.json` — optional list of closed positions, ignored by git
- `types.json` — optional per-ticker fund type overrides, ignored by git

## License

MIT — see [LICENSE](LICENSE).
