# fii-analysis

A local tool that turns brokerage account statements (PDF) into a dividend report for
Brazilian REITs (FIIs) and stocks, and a crypto exchange's spot order export into a
position and profit report. Three screens: the statement report in
[index.html](index.html) and the crypto ledger in [crypto.html](crypto.html), one per kind
of document, and the put board in [options.html](options.html), which reads no document at
all — it lists what B3 published for a handful of shares, so a strike can be picked by
delta and by date. A sidebar carries the three screens and, under them, three lights: how
old the cached data is, whether the watcher is running and how many positions it holds, and
whether a MetaTrader 5 terminal is quoting. Every figure that is easier to see than to read
is also drawn: income by month against its average, annualised return across the strikes of
an expiry, and the payoff of a simulated operation at expiry.

Documents are parsed in the browser with pdf.js and never leave the machine. The
only outbound traffic is the list of tickers and pairs, sent by a small local proxy to a
public quote API so prices, monthly closes and declared dividends can be filled in
automatically, to the Brazilian securities regulator's open data, for the monthly
report every fund files, to the same quote provider's company endpoint, for the
figures behind a share, to the exchange's public price endpoint, for what a pair is
worth today, and to B3's own end-of-session file and the central bank's open series, for
the options listed on a share and the rate they are priced against. No build step, no
database engine, no API key. The one thing written to disk that is not a cache is
`data/trades.json`, the ledger of option operations, because the watcher has to be able to
read them with no browser open.

## What it shows

Per asset:

- Income per share for every month, and the yield that month, measured against the
  closing price of that same month
- Current price against the estimated average purchase price
- Average yield, annualised yield, and how many months of income pay the position back
- Yield against the previous month that paid and against the first one, in percentage
  points, so a month that paid more on a dearer share does not read as an improvement
- Payment status — up to date, skipped a month, late, or stopped paying — measured
  against the asset's own payment schedule, so a company paying quarterly is not
  reported as two months late
- A rating (see below) with the numbers behind it
- First payment month, and any change in the share count between two payments,
  stated in the expanded row
- Estimated average purchase price, which adds gain since purchase, total return
  including income, and yield on cost; it can be overridden by hand per asset
- The fund type (see below), sortable, so paper, brick, agribusiness and fund-of-funds
  positions can be read apart
- Net assets, book value per share, price to book, and the number of shareholders, as
  filed with the regulator
- What the fund declares it actually holds, drawn as a single stacked bar with its
  legend and broken down by asset class — CRIs, LCIs and LIGs, debentures, agribusiness
  receivables, property, stakes in companies, shares of other funds, FIDC and FIP shares,
  stocks — plus the balance-sheet risks that follow from it: debt against net assets, the
  share sitting in construction and land, overdue receivables, share amortisation, and the
  drift of book value per share across the months the fund has filed
- For a share, what stands behind it instead: sector and industry, market capitalisation,
  price to earnings, price to book, payout, return on equity, net margin, debt against
  equity, revenue and profit growth, and two years of declared dividends per share as a
  small chart, with the payment schedule read off it

Per month (matrix view): every ticker against every month in the period, with the
months a fund skipped marked explicitly, totals per month for the whole portfolio, the
yield change against the previous month and against the start, and a row with the net
cash of the brokerage notes settled in each month.

Analysis view: the rating model written out — every component with its weight per class
and what it reads, every discount and ceiling with the threshold that triggers it, the
label bands, and where each number comes from — followed by one card per asset held
today, with its score, its portfolio or dividend chart, and every signal behind the score
next to a plain *bom* / *atenção* / *ruim* verdict.

Portfolio cards: income received, monthly average and median, current month against the
previous one, yield on the current position, the amount put in at the estimated purchase
prices, what the position is worth against that, and the same figure with the income
added.

Crypto screen (from a spot order export, described below), on a page of its own with two
views. **Posições**: what was put in, what is still open at cost and at today's price, the
unrealised result on it, the result already realised on what was sold, what the exchange
rate of the buying currency did to both, and the bottom line against the amount put in —
followed by one row per asset with quantity, average cost, price today and each of those
results, and the most recent orders as they executed. **Ordens**: the export as it stands,
every order newest first, executed or canceled.

Options screen (from B3's published session, described below), also on a page of its own:
the puts listed on the shares being followed, one board per expiry, with **strike**,
**delta** and **expiry** as the columns a strike is chosen on, plus the distance from
today's price, the premium, what that premium returns against the strike and the same
return annualised, the effective entry price if the put is exercised, the implied
volatility behind it and how much the series actually traded. Series are filtered by delta
band — up to 0.15, 0.15 to 0.30, above 0.30 — and by whether anything traded at all.

Three further views turn that board into a desk. **Calculadora** takes a series, a side,
a quantity, the premium the order actually fills at and the costs, and answers with what
the deal pays: premium net of costs, capital tied up against the strike, the return on it
and the same return annualised, the break-even price, the days left and the model's chance
of exercise — then draws the result at expiry as the straight line with one kink that it
is, marked at the strike, at the break-even and at today's price, and writes the same
thing out as a table of prices, from the share 10% up to the share at zero. It carries the
same summary strip the board is read under, over the expiry of the series being simulated.
**Posições** keeps what was actually done: one card per open operation with the share's
price this minute, the series repriced against it, the result that follows, how much of the
premium has been captured, how much of the term has run, the delta now and the entry price
if exercised — and, on each card, the rule that says whether to hold it, close it, roll it
or let it expire, in the words that explain why. It refreshes by the minute while the view
is open, and a switch on the same row sends a WhatsApp message the first time an operation
reaches a share of its premium — half of it, unless another figure is typed in. Closing one
is a matter of typing the exit premium; the result moves to a table of what is already
booked. **Guia** writes out the ten steps an operation goes through from the board to
expiry, what every column is, the order a series is chosen in, where each number misleads
and every exit rule in the order it is tested. It also writes out the mechanics that happen
off the screen — what the broker requires before the first order, where the option is held,
what the margin is, what settles when, what the exercise does and what is owed in tax — and
walks one lot from the order to expiry with the numbers of whichever expiry is on screen,
including what it costs when the share ends below the strike. Then it reads the board
currently on screen back into that same wording — which share, which expiry, how many
series survive the filters and what the best of them pays.

Every table on every screen scrolls inside its own box rather than lengthening the page,
with the head held at the top of that box and the totals row, where there is one, held at
the bottom.

## Usage

Put the documents in `pdfs/` and start the server:

```
python serve.py
```

Open <http://localhost:8000> for the statements, <http://localhost:8000/crypto.html>
for the crypto ledger and <http://localhost:8000/options.html> for the put board; each
screen links to the others. All three run the same script and share what was parsed, so a
document dropped on either of the first two lands where its content belongs, and each
screen only fetches what it shows — no fund filings for the ledger, no spot prices for the
statements, and no documents read at all on the options board. Everything in `pdfs/` is read on load, one level of
sub-directories included, so documents can be filed per source — `pdfs/broker/`,
`pdfs/exchange/` — without any configuration. Files can also be dropped on the page or
picked with **Adicionar extrato**. What a file holds is decided by what matched inside it
and not by its name or its folder, so every document goes through every parser and lands
where it belongs. The page is dark, and says so through `color-scheme`, so scrollbars and
native controls follow.

`serve.py` serves the page and exposes ten endpoints, all but three caching to `.cache/`:
`/api/quotes?tickers=A,B,C` fetches the current price, 5 years of monthly closes and the
dividends declared over those years per ticker (30 minutes), `/api/funds?tickers=A,B,C`
answers with the filings described below (7 days, as the reports are monthly),
`/api/stocks?tickers=A,B,C` answers with the company figures behind a share, and with the
dates already on its calendar — the next results day and the next ex-dividend day (24
hours, as a balance sheet closes once a quarter), `/api/crypto?tickers=AAABBB,CCCBBB` answers
with the spot price of each pair (30 minutes, as a price ages like any other quote),
`/api/options?tickers=A,B` answers with the puts listed on each share in the last session
B3 published, and with the CDI they are priced against (1 hour, as one file covers the
whole day), `/api/ivrank?tickers=A,B` answers with where each share's implied volatility
sits inside its own last year (12 hours, as the yearly file gains one session a day),
`/api/live?tickers=A,B` answers with nothing but the current price of a share
(1 minute, and never written to disk), `/api/marks?series=X,Y` answers with what the
options themselves are being quoted at, when a MetaTrader 5 terminal is feeding
`mt5feed.py`, `/api/trades` is the ledger of option operations — a GET returns it with the
watcher's state, and a POST saves one, drops one, imports a browser's own, or sets the alert
switch and its two thresholds — and `/api/alerts` answers with what the watcher has done about
that ledger, for a page that only wants to show it. Plain
`python -m http.server` also works, but without prices every yield column stays empty.

Parsed entries stay in `localStorage`, so documents from different periods can be
added over time to build a longer history. Duplicates are detected by content and
skipped, so re-reading the same export is harmless — which matters for order exports,
where an order placed in one window and filled in the next appears in both. **Limpar**
wipes the documents read so far. Option operations are the exception: they are typed in
rather than parsed, and they belong to the server rather than to the browser, because the
watcher has to read them when no page is open. They live in `data/trades.json` and are
reached through `/api/trades`; the browser keeps its own copy under
`proventos.optionTrades` only as a fallback for when the server does not answer, and hands
back anything the ledger has not seen the next time it does. The alert switch and its
threshold travel with them. Live prices are held in memory only, never stored.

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
filter between them. A subscription receipt is the exception: it trades under its fund's
own root while the offer is open (`ABCD12` next to `ABCD11`), so a ticker ending in 12
through 19 counts as a fund when its root is held, rather than being judged as if it were
a company.

## The rating

Each asset gets a score from 0 to 100 and one of four labels — *Reforçar*, *Manter*,
*Observar*, *Evitar*. The **Análise** tab renders this whole section from the same
constants the score is computed with, so the page and this file cannot drift apart.

| Component | Weight (REIT / stock) | Measures |
| --- | --- | --- |
| Regularity | 30% / 12% | months paid, skips, and time since the last payment, against the asset's own schedule |
| Income | 25% / 28% | annual yield: average monthly income annualised for a fund, twelve months of dividends over the price for a share |
| Trend | 17% / 15% | last payment per share against the average of the earlier ones; for a share, twelve months of dividends against the twelve before |
| Entry | 13% / 15% | price change since the first month in the data |
| Size | 15% / 10% | net assets filed with the regulator, or market capitalisation, on a log scale |
| Quality | — / 20% | return on equity, net margin and payout |

Income and entry are scored half against a fixed band and half against the rest of the
portfolio. The band alone flattens the ranking — Brazilian REITs cluster near 12% a year,
and a market-wide drop makes every entry look cheap — while a pure ranking would always
crown someone no matter how weak the whole set is. The bands are 8.4% to 16.8% a year for
a REIT and 3% to 10% for a share; above 19.2% and 15% respectively, income is treated as
suspect rather than excellent.

Both classes are scored on a yearly yield, because that is the only footing on which a
fund paying every month and a company paying every quarter can be compared. Regularity
keeps a small weight for shares, measured against the schedule the company actually keeps
rather than against the calendar: the payment cadence is the median gap between declared
dividends over the last three years, defaulting to monthly for a fund and quarterly for a
share, and a quiet month inside that cadence is not a missed payment. A share's history
is read from the declared dividends rather than from the statement, because a quarterly
schedule does not fit in a quarter of statements.

A component with nothing behind it — no filing for the fund, no payment schedule to keep —
hands its weight to the others instead of scoring zero, so a missing report lowers
confidence in the score without lowering the score itself.

Corrections apply after the weighted sum. A yield far above the pack costs 10 points,
because it is usually capital coming back rather than income. An asset that is late or has
stopped paying is capped at 45. A fund with less than R$ 100 million in net assets is
capped at 65: a single default, vacancy or lawsuit moves a fund that size, its shares
trade thinly, and its fixed costs are divided among fewer of them. A fund trading below
70% of its book value is capped at 65 as well — the price is the market disagreeing with
the portfolio the fund reported, and that disagreement is usually about credit. A company
worth less than R$ 2 billion on the market is capped at 70, for the liquidity and the
swings that go with that size. A fund with fewer than three priced payments, or a share
with fewer than four declared dividends, produces no score at all.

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

A share has no filing to read, so the same treatment falls on the company's own figures —
whether the dividend comes out of profit or out of the balance sheet:

| Signal | Threshold | Cost |
| --- | --- | --- |
| Payout above earnings | more than 100% of the trailing profit | 8 |
| Loss | negative net margin over twelve months | 10 |
| Debt | 150% of equity or more | 6 |
| Profit falling | −20% or worse against a year earlier | 4 |
| Full price | price to earnings above 20 | 3 |

Book value per share is the slowest of these to lie. A fund distributing more than it
earns, or carrying loans it has not yet written down, shows it there months before the
price catches up — so the drift is annualised from the filed months and charged in
proportion, not as a flat mark.

Every measurement the score is built from is reported the same way — what it is, what it
reads, and whether that reads well, badly or in between — on the expanded row and on the
analysis card alike, so a score can always be taken apart into the readings that produced
it.

The rating reads an income stream, the size of what stands behind it, and the risks that
statements, filings and public figures declare. Nothing there describes vacancy, contract
duration, the quality of a specific loan, a company's governance or its debt maturities,
and a few months of statements is a small sample. It ranks what is in the data; it is not
investment advice.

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
(`{"ABCD11": "Papel"}`, ignored by git), which overrides everything else.

A share is typed by its sector instead, translated into the wording a broker here uses —
*Energia e saneamento*, *Financeiro*, *Bens industriais* and so on — with the finer
industry shown beside it on the row and on the card. `types.json` overrides that too.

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

## Spot orders

A crypto exchange exports its order history as one row per order — when it was placed, the
pair, the side, what actually filled, at what average price and what that cost — and the
**Cripto** view is built from those rows alone:

```js
const ORDER = new RegExp([
  /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}/,          // placed at
  / (\d{5,}) ([A-Z0-9]{5,15})/,                      // order number, pair
  / [A-Za-z ]+ (BUY|SELL) (?:[\d.]+|-)/,             // type, side, price asked
  ...
]);
```

The pair is never split by hand. The filled amount carries its own asset and the total
carries the one that paid for it, and that is what tells a position apart from money: an
asset that ever appears as the paying side of a trade — a stablecoin, the local currency —
is treated as the currency of the book and not as a position in it, however often it is
bought.

Only filled orders count in the position book; a canceled one reserved money and returned
it, and is listed on the **Ordens** view rather than dropped, because what was tried and
undone is part of reading the history back. The filled rows
are replayed in the order they **executed**, not in the order they were placed, and each
asset is carried at average cost, the same convention as the statements: a buy raises the
quantity and the total cost, a sell removes quantity at the current unit cost and books
the difference as realised. What is left at the end is the open position, priced at the
exchange's current price for the same pair, under the same symbols the export uses — so
nothing has to guess which of the several coins sharing a ticker was traded, or how a
quote provider happens to spell one this year.

The buying currency is a position of its own against the local one, so the report states
it separately: the amount put in is measured at the rate paid for the currency when it was
bought, everything else at the rate today, and the difference between them is reported as
the exchange-rate share of the result rather than mixed into it.

## The put board

Selling a cash-secured put is chosen on three numbers — the strike, how far it is from the
money, and when it expires — and no free quote API carries Brazilian option chains at all.
B3 does: it publishes one file per session, `COTAHIST_D<ddmmyyyy>.ZIP`, with a fixed-width
record for every instrument that traded that day. `/api/options` downloads it once, walks
back up to eight days to skip weekends and holidays, and keeps it for an hour, because a
single file answers for every ticker asked about. Puts are the records with market type
`080`, spot shares are `010`, and an option record carries its underlying's ISIN, so the
two are joined exactly rather than by spelling the ticker root.

What the file gives is the strike, the expiry, the last trade, the best bid and ask, and
how many trades and contracts went through. What it does not give is the greeks, so the
delta is computed here:

- The premium is the mid between bid and ask when both sides are in the book, and the last
  trade when they are not — marked `últ.` on the row, because on a parked series that
  trade can be days old and its return is not executable.
- Implied volatility is inverted from that premium by bisection, against the session's
  closing price of the share and the business days between the session and the expiry.
- The delta is then evaluated again at **today's** price and **today's** remaining
  business days, which is what says whether a strike is still far enough — a fresh delta
  out of an end-of-day premium.
- A series that formed no price of its own inherits the median volatility of its expiry,
  and says so on the row.
- The rate in the model is the CDI of the day, series 4389 of the central bank's SGS API,
  cached for a day.

Days are counted the way B3 quotes a term: business days, excluding the start date and
including the expiry, 252 to a year, with the holiday calendar written out for 2026 to
2028. Everything derived from it follows — the annualised return, the time in the model,
the `du` next to each expiry.

The board opens on the fullest expiry at least two business days out, which lands on the
monthly rather than on a weekly listing five strikes, and on every delta, leaving the
bands as filters to reach for rather than as a wall the board starts behind. The shares
followed — ITSA4, PETR4, ITUB4 and CMIG4 by default — are stored in the browser and can be
added to or dropped on the page.

Two dates are already on the calendar when a series is chosen, and neither is in its
premium. Results day moves the share without saying which way: the gap comes on the
session after the filing, and a delta taken from today's volatility does not price a
jump. The ex-dividend day moves it one way only — the share opens lower by about the
dividend, which walks a sold put toward its strike — and the model behind these deltas
does not discount dividends at all. Both come from `/api/stocks`, and the board, the
calculator and every open position carry a warning when one of them falls before the
expiry. Absence of a warning is not a clear calendar: the quote API publishes a results
date for some B3 tickers and not others, and an ex-dividend date it has not seen is one
it does not report.

A premium is dear or cheap only against what the same share usually charges, and the
session file carries one day. So the rank comes from the other file B3 publishes,
`COTAHIST_A<year>.ZIP` — every session of the year in one download, about 86 MB, parsed in
a couple of seconds and kept for half a day. For each session it finds the share's close,
picks the put closest to the money among those expiring between 8 and 45 business days
out, and inverts the volatility from its premium the same way the board does. Today's
reading is then placed in that distribution twice over: the **rank** is where it falls
between the year's lowest and highest, and the **percentile** is how many of those
sessions closed under it — the fairer of the two whenever one panic day stretched the top
of the range. A high rank is a fat premium: good for the seller, expensive for the buyer,
and usually on its way back toward the median. Fewer than 20 sessions and the card does
not appear, because there is nothing to rank against.

The `Neg.` column carries both halves of liquidity. The count is the trades that series
closed in the session; under it is the spread, the gap between the best bid and the best
ask as a share of the mid between them, which is what a round trip costs before the share
moves at all. Which side is missing decides what can be done and not
merely how well, so the cell names it: `só compra` is a book quoted on the bid alone,
which can be sold into but not bought back out of, `só venda` is the reverse, and
`sem ofertas` is an empty book, where the premium on the row is an old trade rather than
a price.
The contracts that changed hands are in the cell's title.

### The desk

The calculator prices nothing: it reads the series off the same board and applies the
payoff of a put at expiry, which is the premium plus or minus whatever the option is worth
intrinsically. Selling takes the premium in and owes the difference below the strike;
buying pays the premium out and collects that same difference. The premium is editable,
because an order fills where the book is when it is sent and not where the session closed,
and the share lot is a hundred, which is how B3 quotes and trades equity options.

A recorded operation stores what it was opened at — series, side, quantity, premium,
costs, strike, expiry, date and the volatility the premium implied — so it still reads if
the series stops trading or the share is no longer followed, and so the watcher can reprice
it without going back to the chain. It is written to `data/trades.json` as it is typed. The chain fetched covers the shares being followed plus the
shares of anything still open, for that reason. What is computed against it every day is
the share of the premium already captured, the business days left against the whole term,
and the delta as it stands now; the verdict on the card is the first rule in `EXIT_RULES`
that matches, tested in this order for a sold put:

| Verdict | Fires when |
| --- | --- |
| Encerrar ou rolar | delta at or above 0.45 — exercise has stopped being unlikely |
| Rever a posição | the open loss is twice the premium received or worse |
| Rolar | 5 business days or fewer left with delta at or above 0.15 |
| Deixar vencer | 3 days or fewer left with delta at or below 0.05 |
| Encerrar | 80% or more of the premium captured with term still to run |
| Atenção | the share is below the effective entry price |
| Deixar correr | none of the above |

A bought put is read on its own four rules — doubling is taken, a cheap put near expiry is
closed, half the premium gone is a reason to look again, and otherwise it runs. The
thresholds are constants in the same object the **Guia** view renders from, so changing one
changes the rule, the card and the documentation on screen together.

### The watcher

An open position is marked at whichever of three prices is closest to the market, and the
card always says which one it used. Best is the series itself, quoted live by a MetaTrader 5
terminal through the bridge described below. Without one, B3 publishes the option book once,
after the close, while the share trades all session — so the series is modelled instead: the
volatility the session's premium implied, put back into the same Black-Scholes put against
the price the share is trading at this minute. Last is the premium the session closed at,
for a series nothing else can price. Only the middle one is an estimate, and it is labelled
as one wherever it appears, including in the WhatsApp message.

The alert runs on the server, not on the page, so it still fires with the browser closed —
and so does the ledger it reads, which is the reason the operations are kept in a file
rather than in the browser. A thread walks the open positions once a minute and reprices
each one, and a sold put reaches four moments worth a message:

- **the premium has been earned** — the open result passed the trigger, a share of the
  premium taken in, which is the signal to buy the series back and be done with it;
- **the result has run against it** — a whole premium in the red for a sale, half of one
  for a purchase, which is where a short option is usually cut;
- **the delta passed its ceiling** — the strike stopped being comfortably far and the
  series is now a bet on the share rather than rent on it, which is the moment to roll;
- **the share touched the strike** — a marker, not an event: these puts are European and
  nobody is assigned before the expiry.

The last two only mean anything to the side that is short the strike; for whoever bought
the put, a fat delta and a share at the strike are the operation working, and the first
alert already covers that. Each fires once per position and per kind, so a share hovering
around its strike says so once rather than every minute for a week, and the record of what
was said is dropped with the operation. Both thresholds are set on the page — the trigger
as a share of the premium, the ceiling as a delta. Nothing on the page has to be open for
any of it, and closing the tab changes nothing.

Where the message goes is `notify.json` in the project root, which is not in git and does
not have to exist — without it the message is printed on the server's terminal and the page
says so. Three ways to send one:

```json
{ "provider": "callmebot", "phone": "+5511999999999", "apikey": "123456" }
```

CallMeBot is free and needs no account: message its number once from the WhatsApp line that
will receive the alerts, and it answers with the key. The other two:

```json
{ "provider": "twilio", "sid": "AC…", "token": "…", "phone": "+5511999999999" }
{ "provider": "webhook", "url": "https://…", "headers": {}, "body": {} }
```

Twilio sends from its WhatsApp sandbox unless `from` names another number. The webhook
posts `{"text": "…"}` merged with `body`, which is the way in for anything else — a Meta
Cloud API call, an automation that already holds the credentials, or a different channel
altogether.

### The MetaTrader 5 bridge

`mt5feed.py` publishes what a running MetaTrader 5 terminal sees — bid, ask, mid and last
trade — as JSON on `127.0.0.1:8765`. It is read-only: it places no orders and reads no
positions, and the login it uses only has to be able to see quotes. With it running, the
option series carry real prices instead of modelled ones, both on the cards and in the
alert; without it, everything falls back to the model and nothing breaks.

```
python mt5feed.py          # terminal A, beside the broker's MT5
python serve.py 8000       # terminal B, the site
```

`serve.py` asks the bridge and, when nothing answers, stops asking for 30 seconds rather
than blocking a page load on a feed that is not there. `mt5.json` is optional and ignored by
git: an open, logged-in terminal needs no configuration at all, and the file is only for
having `mt5feed.py` start and log into the terminal itself, or for pointing `serve.py` at a
bridge on another host.

```json
{ "path": "C:/…/terminal64.exe", "login": 123456, "password": "…", "server": "…" }
{ "url": "http://192.168.0.10:8765" }
```

The reason it is a separate process rather than an import is portability. The `MetaTrader5`
package is a native Windows module that talks to the terminal over local IPC, and there is
no Linux build of it — so on a Linux host the terminal, a Windows Python and `mt5feed.py`
all run inside Wine, while `serve.py` stays native and only fetches a URL. That needs a
virtual display (`xvfb-run`) since the terminal has a GUI even when nothing is looking at
it, and the terminal has to stay logged in for the feed to mean anything, which is the real
cost of running this on a server rather than on a desktop.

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
- The same endpoint is the only source for the dated events an option is warned about,
  and it carries a results date for some B3 companies and not for others. A board with
  no warning on it has not been checked against the company's own calendar; it has been
  checked against what that endpoint happens to know. The ex-dividend date is better
  covered but is still one provider's record, and a date the company moves after the
  fact is a date this reports late.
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
- A payment schedule is inferred, not declared: a company that pays a dividend and an
  interest-on-equity instalment in consecutive months reads as paying more often than it
  really does, and one that has just changed its policy is read on its old cadence until
  three years of history catch up.
- Company figures come from the same public endpoint as the quotes, computed on trailing
  twelve months. A holding company that earns from stakes it does not consolidate can
  report a net margin above 100%; the number is shown as filed and left out of the quality
  score rather than read as excellence.
- Nothing reconstructs a share's dividend history from the statements: a company held for
  years but absent from the loaded period is rated on its declared dividends and on
  today's price, not on what the position actually earned.
- The order export carries no fee per order, so the real cost of a position is slightly
  higher and its result slightly lower than reported.
- Deposits, withdrawals, conversions, rewards and transfers are not in an order export.
  Only what was bought and sold is, which is why no balance of the buying currency is
  reconstructed — the report states positions and results, not an account balance.
- An order export names no rate against the local currency except through the pairs
  actually traded. When the buying currency was never bought inside the exported window,
  the amount put in is measured at today's rate.
- The option chain is an end-of-session file, not a live book: a series that did not trade
  that day is not in it at all, and the premiums are the ones the session closed on. The
  share price at the top of the screen is current, the premiums below it are not.
- The delta is a model output, not a probability of exercise, and the model is European
  while the series B3 lists on shares are American and worth slightly more. It also
  assumes no dividend inside the window, which B3 partly handles by adjusting the strikes.
- Implied volatility cannot be inverted from every premium — a price under the discounted
  intrinsic value, or above the strike, fits no volatility — and those series fall back to
  the median of their expiry.
- Deep in-the-money series show implausible annualised returns, because their premium is
  mostly intrinsic value and often comes from a single stale trade. They are outside the
  default delta band and flagged when the premium is a last trade rather than a mid.
- The holiday calendar is written out rather than fetched, so it has to be extended past
  2028.
- The calculator answers for the expiry and for nothing before it. A sold put closed early
  pays whatever the book asks that day, which depends on the share's price and on the
  volatility, neither of which the straight line at expiry describes.
- Nothing is read from the broker: an operation exists on the screen because it was typed
  in. Quantities, premiums and costs are taken as given, an exercise is not detected, and a
  rolled position is two records rather than one.
- Costs are a single field per operation. Brokerage, exchange fees and the tax due on the
  result are not modelled, and the tax in particular is settled monthly over everything
  traded rather than per operation.
- An open operation is marked at the best of three prices, and only the first is a quote:
  the series as MetaTrader 5 sees it, the series modelled from the share's price of this
  minute, or the premium the last session closed at. The card names which one it used, and
  a series that never traded has only the last of the three, which can be days old.
- The exit rules are thresholds on delta, on time and on the share of the premium
  captured. They read the position and not the reason it was opened, so a put sold to be
  exercised on purpose is judged as if exercise were the thing to avoid.
- Without the MetaTrader 5 bridge, the series price that moves intraday is a model
  output, not a quote. It is what the option would be worth if the volatility had not
  changed since the close, and volatility is exactly what moves on the days that matter.
  The real book can be well away from it, and a wide spread is not in it at all.
- With the bridge, an option the broker's feed does not carry, or a series outside the
  Market Watch that cannot be added to it, simply falls back to the model — and an account
  without B3 options market data carries none of them. A tick older than half an hour is
  treated as no tick, since an option nobody has touched since the open still reports the
  last one.
- The bridge only prices the series a position is open on. The board is still the closing
  file B3 publishes, because marking a whole chain would mean subscribing to hundreds of
  symbols per share on every poll.
- The share price behind it is a public quote endpoint with a delay of its own, refreshed
  at most once a minute, and it answers with the last close while the market is shut — an
  alert can therefore fire outside trading hours on a price nobody can trade at.
- An alert is said once per operation and never taken back. A position that crosses the
  threshold, comes back and crosses it again is announced only the first time.
- The ledger is a file on the machine running `serve.py`, so operations recorded from one
  browser are the same ones any other browser sees, and the watcher reads them whether a
  page is open or not. The reverse also holds: nothing recorded while the server is down
  reaches the watcher until a page is loaded against it again and hands its copy over.
- The holiday calendar is written out twice, in `app.js` and in `serve.py`, and the screen
  and the alert only agree while the two match.

## Files

- [index.html](index.html) — statement report page
- [crypto.html](crypto.html) — crypto ledger page
- [options.html](options.html) — put board page
- [style.css](style.css) — styling
- [logo.svg](logo.svg) — the mark in the sidebar and the browser tab
- [app.js](app.js) — PDF parsing, metrics, rendering
- [serve.py](serve.py) — static server, quote proxy, regulator filings, company figures,
  spot prices and the option chain
- `pdfs/` — local folder for documents, one sub-folder per source, ignored by git
- `data/trades.json` — the ledger of option operations and the alert settings, written by
  the server, ignored by git
- `sold.json` — optional list of closed positions, ignored by git
- `types.json` — optional per-ticker fund type overrides, ignored by git
- `notify.json` — optional WhatsApp or webhook credentials for the alerts, ignored by git
- `mt5.json` — optional MetaTrader 5 terminal path, login or bridge URL, ignored by git
- `mt5feed.py` — the bridge between a MetaTrader 5 terminal and the server, run separately

## License

MIT — see [LICENSE](LICENSE).
