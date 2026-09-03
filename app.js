/*
 * Reads brokerage statements (PDF) in the browser and reports income per ticker.
 * Statements are parsed locally with pdf.js; prices come from the quote proxy in
 * serve.py. Nothing but the ticker list ever leaves the machine.
 */
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const STORE = {
  entries: 'proventos.entries',
  trades: 'proventos.trades',
  costs: 'proventos.costs',
  sources: 'proventos.sources',
  quotes: 'proventos.quotes',
  sold: 'proventos.sold',
  types: 'proventos.types',
  funds: 'proventos.funds',
};
const QUOTE_TTL = 30 * 60 * 1000;
const FUND_TTL = 7 * 24 * 60 * 60 * 1000;  /* the CVM filings are monthly */

const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

let entries = read(STORE.entries, []);
let trades = read(STORE.trades, []);
let costs = read(STORE.costs, {});
let sources = read(STORE.sources, []);
let quotes = read(STORE.quotes, { at: 0, data: {} });
/* Which positions were closed: the statement shows the income stop, never the reason. */
let sold = new Set(read(STORE.sold, []));
/* Manual segment per ticker, for whatever the name does not reveal. */
let types = read(STORE.types, {});
/* What each fund reported to the CVM: size, book value, shareholders, holdings. */
let funds = read(STORE.funds, { at: 0, data: {} });
const ui = { view: 'asset', kind: 'fii', query: '', sort: 'total', expanded: new Set() };

/* -------------------------------------------------- parsing */

/* One rule per kind of statement line. New broker or new wording: add a rule. */
const RULES = [
  { match: /RENDIMENTOS?\s+DE\s+CLIENTES/i, kind: 'Rendimento' },
  { match: /DIVIDENDOS?\s+DE\s+CLIENTES/i, kind: 'Dividendo' },
  { match: /JUROS\s+S\/\s*CAPITAL/i, kind: 'JCP' },
  { match: /PROVENTOS?/i, kind: 'Provento' },
];
/* Trades settle as one aggregated note, with no ticker and no share count. */
const TRADE = /OPERA[ÇC][ÕO]ES\s+EM\s+BOLSA/i;
const NOTE = /NOTA\s+N[º°O]?\s*(\d+)/i;
const LINE = /^(\d{2}\/\d{2}\/\d{4})\s+(\d{2}\/\d{2}\/\d{4})\s+(.+)$/;
const MONEY = /(-?)R\$\s?([\d.]+,\d{2})/g;
const TICKER = /\b([A-Z]{4}\d{1,2})\b/;
const SHARES = /S\/\s*([\d.]+)/;

const toNumber = (text) => Number(text.replace(/\./g, '').replace(',', '.'));
const toISO = (date) => date.split('/').reverse().join('-');

/*
 * pdf.js hands back one item per glyph run, so the visual gap between runs is
 * what tells words apart. Anything else glues columns together or explodes
 * "R$ 1,14" into single characters.
 */
function joinRun(items) {
  let text = '';
  let cursor = null;
  for (const item of items) {
    if (cursor !== null && item.x - cursor > 0.8) text += ' ';
    text += item.str;
    cursor = item.x + item.width;
  }
  return text.trim();
}

async function pdfToLines(data) {
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const lines = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    const rows = new Map();
    for (const item of content.items) {
      if (!item.str.trim()) continue;
      const baseline = Math.round(item.transform[5]);
      const row = [...rows.keys()].find((y) => Math.abs(y - baseline) <= 2) ?? baseline;
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push({ x: item.transform[4], width: item.width || 0, str: item.str });
    }
    [...rows.entries()]
      .sort((a, b) => b[0] - a[0])
      .forEach(([, items]) => lines.push(joinRun(items.sort((a, b) => a.x - b.x))));
  }
  return lines;
}

function parseLines(lines) {
  const clean = lines.map((line) => line.replace(/\s+/g, ' ').trim());
  const income = [];
  const notes = [];

  clean.forEach((line, index) => {
    const columns = LINE.exec(line);
    if (!columns) return;

    const [, , movedAt, body] = columns;
    /* A description can wrap to its own line; the dated line keeps the amounts. */
    const context = [body, clean[index - 1], clean[index + 1]]
      .filter((text) => text && !LINE.test(text))
      .join(' ');

    const amounts = [...body.matchAll(MONEY)].map((m) => (m[1] === '-' ? -1 : 1) * toNumber(m[2]));
    if (!amounts.length) return;
    /* Statement columns end with "value balance"; single value means no balance. */
    const value = amounts.length >= 2 ? amounts[amounts.length - 2] : amounts[0];
    const balance = amounts.length >= 2 ? amounts[amounts.length - 1] : null;

    /* A self-describing line wins; context only fills in wrapped descriptions. */
    const ownRule = RULES.find((r) => r.match.test(body));
    const ownTicker = TICKER.exec(body);

    if (!(ownRule && ownTicker) && TRADE.test(context)) {
      notes.push({ date: toISO(movedAt), value, note: (NOTE.exec(context) || [])[1] ?? null });
      return;
    }

    const rule = ownRule || RULES.find((r) => r.match.test(context));
    const ticker = ownTicker || TICKER.exec(context);
    if (!rule || !ticker || value <= 0) return;

    const shares = SHARES.exec(body);
    income.push({
      date: toISO(movedAt),
      ticker: ticker[1],
      shares: shares ? Number(shares[1].replace(/\./g, '')) : null,
      value,
      balance,
      kind: rule.kind,
    });
  });

  return { income, notes };
}

/* -------------------------------------------------- ingestion */

const fingerprint = (e) => [e.date, e.kind, e.ticker, e.shares, e.value, e.balance].join('|');
const noteprint = (n) => [n.date, n.note, n.value].join('|');

async function ingest(name, data) {
  const known = new Set(entries.map(fingerprint));
  const seenNotes = new Set(trades.map(noteprint));
  const { income, notes } = parseLines(await pdfToLines(data));
  const fresh = income.filter((e) => !known.has(fingerprint(e)));

  entries = entries.concat(fresh).sort((a, b) => a.date.localeCompare(b.date));
  trades = trades.concat(notes.filter((n) => !seenNotes.has(noteprint(n))))
    .sort((a, b) => a.date.localeCompare(b.date));
  sources = sources.filter((s) => s.name !== name).concat({ name, count: income.length });
  write(STORE.entries, entries);
  write(STORE.trades, trades);
  write(STORE.sources, sources);
  return fresh.length;
}

async function ingestFiles(files) {
  let added = 0;
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name)) continue;
    say(`Lendo ${file.name}…`);
    added += await ingest(file.name, new Uint8Array(await file.arrayBuffer()));
  }
  render();
  say(added ? `${added} lançamentos adicionados` : 'Nenhum lançamento novo', 4000);
  loadQuotes();
}

/* Statements dropped in pdfs/ are picked up on load through the directory index. */
async function ingestFolder() {
  let listing;
  try {
    const response = await fetch('pdfs/');
    if (!response.ok) return;
    listing = await response.text();
  } catch { return; }

  const base = new URL('pdfs/', location.href);
  const links = [...new DOMParser().parseFromString(listing, 'text/html').querySelectorAll('a[href]')]
    .map((a) => new URL(a.getAttribute('href'), base))
    .filter((url) => /\.pdf$/i.test(url.pathname));

  let added = 0;
  for (const url of links) {
    const name = decodeURIComponent(url.pathname.split('/').pop());
    if (sources.some((s) => s.name === name)) continue;
    say(`Lendo ${name}…`);
    const response = await fetch(url);
    if (!response.ok) continue;
    added += await ingest(name, new Uint8Array(await response.arrayBuffer()));
  }
  if (added) { render(); say(`${added} lançamentos adicionados`, 4000); }
}

/* -------------------------------------------------- quotes */

/*
 * A sale is invisible in the document — payments simply end. sold.json is an optional
 * local list of closed positions, kept out of the repository like the statements are.
 */
async function loadSold() {
  try {
    const response = await fetch('sold.json');
    if (!response.ok) return;
    const list = await response.json();
    if (!Array.isArray(list)) return;
    const before = sold.size;
    list.forEach((ticker) => sold.add(String(ticker).toUpperCase()));
    if (sold.size !== before) write(STORE.sold, [...sold]);
  } catch { /* no file, no change */ }
}

async function loadTypes() {
  try {
    const response = await fetch('types.json');
    if (!response.ok) return;
    const map = await response.json();
    if (!map || typeof map !== 'object') return;
    types = { ...map, ...types };
    write(STORE.types, types);
  } catch { /* no file, no change */ }
}

async function loadQuotes(force) {
  const tickers = [...new Set(entries.map((e) => e.ticker))];
  if (!tickers.length) return;

  const stale = Date.now() - quotes.at > QUOTE_TTL;
  const missing = tickers.filter((t) => !quotes.data[t]);
  if (!force && !stale && !missing.length) return;

  say('Buscando cotações…');
  try {
    const response = await fetch(`api/quotes?tickers=${tickers.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    quotes = { at: Date.now(), data: { ...quotes.data, ...(await response.json()) } };
    write(STORE.quotes, quotes);
    render();
    const failed = tickers.filter((t) => !quotes.data[t]?.price).length;
    say(failed ? `Cotações atualizadas · ${failed} sem cotação` : 'Cotações atualizadas', 4000);
  } catch {
    say('Cotações indisponíveis — inicie com python serve.py', 8000);
  }
}

/* The statement prices a fund; only its filing says how big and how solid it is. */
async function loadFunds() {
  const tickers = [...new Set(entries.map((e) => e.ticker))].filter((t) => /11$/.test(t));
  if (!tickers.length) return;

  const stale = Date.now() - funds.at > FUND_TTL;
  const missing = tickers.filter((t) => !funds.data[t]);
  if (!stale && !missing.length) return;

  try {
    const response = await fetch(`api/funds?tickers=${tickers.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    funds = { at: Date.now(), data: { ...funds.data, ...(await response.json()) } };
    write(STORE.funds, funds);
    render();
  } catch { /* the report works without the filings, minus the size of each fund */ }
}

/* -------------------------------------------------- model */

const monthOf = (date) => date.slice(0, 7);
const monthsBetween = (a, b) => {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (ay - by) * 12 + (am - bm);
};
const shiftMonth = (month, step) => {
  const [year, index] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, index - 1 + step, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};
const monthRange = (from, to) => {
  const months = [];
  for (let m = from; monthsBetween(to, m) >= 0; m = shiftMonth(m, 1)) months.push(m);
  return months;
};

/*
 * A statement says nothing about what a fund owns, and its name usually does. The quote
 * API's industry covers part of the rest; anything still unmatched stays unlabelled
 * rather than guessed. New wording: add a rule. types.json overrides all of it.
 */
const SEGMENTS = [
  { type: 'FoF', match: /\bFOF|FOFII|FUNDOS? DE FUNDOS|FDO DE FDOS/i },
  { type: 'Agro', match: /FIAGRO|\bAGRO|AGR[ÍI]COLA|TERRA[SX]/i },
  { type: 'Papel', match: /RECEB\w{0,2}VEIS|CR[ÉE]DITO|\bCRI\b|RENDA FIXA|HIGH YIELD|SECURITIES|RENDIMENTOS IMOBILI/i },
  { type: 'Híbrido', match: /HEDGE FUND|MULTIESTRAT|MULTI ESTRAT|H[ÍI]BRIDO/i },
  { type: 'Tijolo', match: /LOG[ÍI]STIC|GALP[ÃA]|SHOPPING|VAREJO|MALL|LAJES|CORPORATE|ESCRIT[ÓO]RIO|OFFICE|RESIDENCIAL|RENDA URBANA|HOTEL|HOSPITAL|EDUCACIONAL|IM[ÓO]VEIS/i },
];
const INDUSTRIES = [
  { type: 'Papel', match: /Mortgage/i },
  { type: 'Tijolo', match: /Industrial|Office|Retail|Residential|Hotel|Healthcare/i },
];

function segmentOf(ticker, quote) {
  if (types[ticker]) return types[ticker];
  const name = quote.name || '';
  const industry = quote.industry || '';
  return (SEGMENTS.find((rule) => rule.match.test(name))
    || INDUSTRIES.find((rule) => rule.match.test(industry)) || {}).type ?? null;
}

/* Monthly closes are sparse before the first trade; fall back to the newest earlier month. */
function closeAt(closes, month) {
  if (closes[month] != null) return closes[month];
  const earlier = Object.keys(closes).filter((m) => m <= month).sort();
  return earlier.length ? closes[earlier[earlier.length - 1]] : null;
}

/*
 * The statement never prices a trade, but a change in the share count dates one to the
 * window between two payments, and the monthly closes price that window. The opening
 * position is priced at the close before the first payment, which is the best the data
 * allows: whatever was bought earlier is not in the document. Sales leave the unit cost
 * alone, as in average-cost accounting.
 */
function estimateBasis(history, closes) {
  const opening = history[0];
  const openingClose = closeAt(closes, shiftMonth(opening.month, -1)) ?? opening.close;
  if (!opening.shares || openingClose == null) return null;

  let shares = opening.shares;
  let spent = shares * openingClose;
  let priced = true;

  for (const month of history) {
    if (!month.sharesChange) continue;
    const unit = spent / shares;

    if (month.sharesChange < 0) {
      shares += month.sharesChange;
      spent = unit * shares;
      continue;
    }

    const window = [closeAt(closes, shiftMonth(month.month, -1)), month.close].filter((c) => c != null);
    if (!window.length) {
      priced = false;
      continue;
    }
    spent += month.sharesChange * (window.reduce((a, b) => a + b, 0) / window.length);
    shares += month.sharesChange;
  }

  return shares > 0 ? { price: spent / shares, priced } : null;
}

function buildAsset(ticker, own, current) {
  const quote = quotes.data[ticker] || {};
  const fund = funds.data[ticker] || {};
  const closes = quote.closes || {};
  const price = quote.price ?? null;

  const paid = new Map();
  for (const entry of own) {
    const month = monthOf(entry.date);
    const bucket = paid.get(month) ?? { month, value: 0, shares: null };
    bucket.value += entry.value;
    if (entry.shares != null) bucket.shares = Math.max(bucket.shares ?? 0, entry.shares);
    paid.set(month, bucket);
  }

  const first = [...paid.keys()].sort()[0];
  const history = monthRange(first, current).map((month) => paid.get(month) ?? { month, value: 0, shares: null, skipped: true });

  /* Some lines omit the share count; carry the nearest known position. */
  let carried = null;
  for (const month of history) {
    if (month.shares == null) month.shares = carried;
    else carried = month.shares;
  }
  for (let i = history.length - 2; i >= 0; i--) {
    if (history[i].shares == null) history[i].shares = history[i + 1].shares;
  }
  /* A skipped month has no yield, so a comparison points at the last month that paid. */
  let previousYield = null;
  history.forEach((month, i) => {
    month.perShare = month.shares && !month.skipped ? month.value / month.shares : null;
    month.close = closeAt(closes, month.month);
    month.yield = month.perShare && month.close ? (month.perShare / month.close) * 100 : null;
    const previous = history[i - 1];
    month.change = previous && previous.value ? (month.value / previous.value - 1) * 100 : null;
    /* Yields compare in percentage points: a 1,20% month against a 1,10% one is +0,10 p.p. */
    month.dyChange = previousYield != null && month.yield != null ? month.yield - previousYield : null;
    if (month.yield != null) previousYield = month.yield;
    /* Trades are not itemised in the statement; the share count on each payment is. */
    month.sharesChange = previous && previous.shares != null && month.shares != null
      && month.shares !== previous.shares
      ? month.shares - previous.shares
      : null;
  });

  const payments = history.filter((m) => !m.skipped);
  const last = payments[payments.length - 1];
  const firstPaid = payments[0];
  const firstYield = payments.find((m) => m.yield != null)?.yield ?? null;
  const skipped = history.filter((m) => m.skipped && m.month < last.month).length;
  const gap = monthsBetween(current, last.month);
  const total = payments.reduce((sum, m) => sum + m.value, 0);
  const perShareValues = payments.filter((m) => m.perShare != null);
  const avgPerShare = perShareValues.length
    ? perShareValues.reduce((sum, m) => sum + m.perShare, 0) / perShareValues.length
    : null;

  const closed = sold.has(ticker);
  const estimate = estimateBasis(history, closes);
  const cost = costs[ticker] ?? estimate?.price ?? null;
  const startClose = closeAt(closes, first);
  const position = price && last.shares && !closed ? price * last.shares : null;

  return {
    ticker,
    history,
    class: /11$/.test(ticker) ? 'fii' : 'acao',
    name: quote.name ?? null,
    segment: /11$/.test(ticker) ? segmentOf(ticker, quote) : 'Ação',
    netWorth: fund.netWorth ?? null,
    bookValue: fund.bookValue ?? null,
    holders: fund.holders ?? null,
    holds: fund.holds ?? null,
    credit: fund.holds ? shareOf(fund.holds, CREDIT) : null,
    leverage: fund.leverage ?? null,
    building: fund.building ?? null,
    overdue: fund.overdue ?? null,
    amortized: fund.amortized ?? null,
    book: fund.book ?? null,
    bookDrift: fund.book ? (1 + fund.book.change) ** (12 / fund.book.months) - 1 : null,
    filedAt: fund.month ?? null,
    priceToBook: price != null && fund.bookValue ? price / fund.bookValue : null,
    price,
    close: last.close,
    shares: last.shares,
    position,
    total,
    average: total / payments.length,
    perShare: last.perShare,
    avgPerShare,
    yield: last.yield,
    avgYield: avgPerShare && price ? (avgPerShare / price) * 100 : null,
    change: last.change,
    dyChange: last.dyChange,
    dySince: last.yield != null && firstYield != null && last !== firstPaid ? last.yield - firstYield : null,
    moves: history.filter((m) => m.sharesChange),
    paidMonths: payments.length,
    firstMonth: first,
    lastMonth: last.month,
    skipped,
    gap,
    sold: closed,
    state: closed ? 'sold' : gap >= 3 ? 'stop' : gap === 2 ? 'late' : skipped ? 'miss' : 'ok',
    priceChange: price && startClose ? (price / startClose - 1) * 100 : null,
    cost,
    costEstimate: estimate?.price ?? null,
    costEstimated: costs[ticker] == null && estimate != null,
    costPartial: estimate ? !estimate.priced : false,
    costChange: price && cost ? (price / cost - 1) * 100 : null,
    yieldOnCost: avgPerShare && cost ? (avgPerShare / cost) * 100 : null,
    gain: price && cost && last.shares && !closed ? (price - cost) * last.shares : null,
  };
}

/*
 * A mechanical read of the only evidence the document carries: how reliably the asset
 * paid, how much it pays per real invested, where the payment is heading, and how the
 * price moved while it paid. It ranks an income stream, not a company — nothing here
 * knows about vacancy, leverage, debt or results.
 *
 * Income and entry price are scored half against a fixed band and half against the rest
 * of the portfolio. The band alone flattens everything (Brazilian FIIs cluster near 1%
 * a month, and a market-wide drop makes every entry look cheap); the ranking alone would
 * always crown someone, however weak the whole set is.
 *
 * Weights differ by class because a FII skipping a month is a defect, while a stock
 * paying twice a year is normal; regularity's weight moves to the income level.
 */
const RATING = {
  fii: { regular: 0.30, income: 0.25, trend: 0.17, entry: 0.13, size: 0.15, band: [0.70, 1.40], high: 1.60 },
  acao: { regular: 0, income: 0.45, trend: 0.25, entry: 0.30, size: 0, band: [0.20, 0.80], high: 1.20 },
};
const SMALL_FUND = 100e6;
const DEEP_DISCOUNT = 0.7;
/* Thresholds for what the fund holds: past these, the risk is worth naming. */
const HEAVY_CREDIT = 0.7;
const HEAVY_DEBT = 0.25;
const LATE_CREDIT = 0.05;
const BOOK_DRIFT = 0.03;
const UNDER_WORKS = 0.25;
const OUTSOURCED = 0.5;
/* Everything a fund lends: it defaults, it is repriced, it does not empty out. */
const CREDIT = ['cri', 'lci', 'divida', 'credito', 'creditorios'];
const shareOf = (holds, keys) => keys.reduce((sum, key) => sum + (holds[key] ?? 0), 0);
const GRADES = [
  { from: 70, label: 'Reforçar', tone: 'ok' },
  { from: 52, label: 'Manter', tone: 'hold' },
  { from: 35, label: 'Observar', tone: 'watch' },
  { from: -1, label: 'Evitar', tone: 'bad' },
];

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const inBand = ([low, high], value) => clamp01((value - low) / (high - low));

/* Position of a value among its peers, 0 for the worst and 1 for the best. */
function rankOf(values, value) {
  if (values.length < 2) return 0.5;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.indexOf(value) / (sorted.length - 1);
}

function scorable(asset) {
  return !asset.sold && asset.history.filter((m) => !m.skipped && m.perShare != null).length >= 3 && asset.avgYield != null;
}

/* Net assets on a log scale: R$50 mi is a fund that a single default moves, R$2 bi is not. */
const sizeScore = (netWorth) => clamp01((Math.log10(netWorth) - 7.7) / 1.6);

function trendOf(asset) {
  const paid = asset.history.filter((m) => !m.skipped && m.perShare != null);
  const earlier = paid.slice(0, -1);
  const baseline = earlier.reduce((sum, m) => sum + m.perShare, 0) / earlier.length;
  return paid[paid.length - 1].perShare / baseline;
}

function rate(asset, portfolio) {
  const rule = RATING[asset.class];
  const paid = asset.history.filter((m) => !m.skipped && m.perShare != null);

  if (asset.sold) {
    return {
      score: null,
      label: 'Vendido',
      tone: 'none',
      notes: [`Posição encerrada · recebeu ${money(asset.total)} enquanto durou`],
    };
  }

  if (!scorable(asset)) {
    return {
      score: null,
      label: 'Poucos dados',
      tone: 'none',
      notes: [`${paid.length} pagamento${paid.length === 1 ? '' : 's'} com cotação e quantidade no período`,
        'Adicione extratos de períodos anteriores para avaliar'],
    };
  }

  const peers = portfolio.filter((a) => a.class === asset.class && scorable(a));
  const trend = trendOf(asset);
  const parts = {
    regular: clamp01(1 - asset.skipped * 0.35 - Math.max(0, asset.gap - 1) * 0.5),
    income: (inBand(rule.band, asset.avgYield) + rankOf(peers.map((a) => a.avgYield), asset.avgYield)) / 2,
    /* A third more per share is as good as this gets; a third less, as bad. */
    trend: clamp01(0.5 + (trend - 1) * 1.5),
    /* Income being equal, a price that fell is a cheaper entry than one that ran up. */
    entry: (clamp01(0.5 - (asset.priceChange ?? 0) / 20)
      + rankOf(peers.map((a) => -(a.priceChange ?? 0)), -(asset.priceChange ?? 0))) / 2,
  };
  if (asset.netWorth) parts.size = sizeScore(asset.netWorth);

  /* A part with nothing behind it — no filing, no payment schedule to keep — hands
     its weight to the rest instead of scoring zero. */
  const weighed = Object.keys(parts).filter((key) => rule[key] > 0);
  const total = weighed.reduce((sum, key) => sum + rule[key], 0);
  let score = Math.round(100 * weighed.reduce((sum, key) => sum + parts[key] * rule[key], 0) / total);

  const notes = [
    `Pagou ${paid.length} de ${asset.history.length} ${asset.history.length === 1 ? 'mês' : 'meses'}${asset.skipped ? ` · ${asset.skipped} sem pagamento` : ''}`,
    `DY médio ${percent(asset.avgYield)} ao mês · ${percent(asset.avgYield * 12)} ao ano`,
    `Rendimento por cota ${signed((trend - 1) * 100)} contra a média anterior`,
    `Cotação ${signed(asset.priceChange)} desde ${monthLabel(asset.firstMonth)}`,
  ];

  if (asset.netWorth) {
    notes.push(`Patrimônio líquido ${compact(asset.netWorth)}${asset.holders ? ` · ${asset.holders.toLocaleString('pt-BR')} cotistas` : ''} em ${monthLabel(asset.filedAt)}`);
  } else if (asset.class === 'fii') {
    notes.push('Sem informe da CVM: o porte do fundo ficou fora da nota');
  }
  if (asset.holds) notes.push(`Investe em ${holdsLabel(asset.holds)}`);
  if (asset.priceToBook) {
    notes.push(`Negocia a ${asset.priceToBook.toFixed(2).replace('.', ',')} do valor patrimonial de ${money(asset.bookValue)} por cota`);
  }

  /* A yield this far above the pack is usually capital coming back, not income. */
  if (asset.avgYield > rule.high) {
    score -= 10;
    notes.push('Renda acima do usual: verificar se não é devolução de capital');
  }
  if (asset.state !== 'ok') {
    score = Math.min(score, 45);
    notes.push('Pagamento fora do padrão: confirmar se houve venda ou suspensão');
  }
  /* A fund this small is one default or one lawsuit away from being another fund. */
  if (asset.netWorth && asset.netWorth < SMALL_FUND) {
    score = Math.min(score, 65);
    notes.push('Patrimônio pequeno: menos liquidez, mais concentração e custo fixo maior por cota');
  }
  /* Book value is what the fund says its assets are worth; a price this far below it
     is the market saying the paper will not be paid in full. */
  if (asset.priceToBook && asset.priceToBook < DEEP_DISCOUNT) {
    score = Math.min(score, 65);
    notes.push('Cotação bem abaixo do valor patrimonial: o mercado desconta a carteira declarada');
  }
  /* What a fund holds is what can go wrong with it: a loan defaults, a building
     empties, an unfinished one has no tenant yet. */
  if (asset.credit >= HEAVY_CREDIT) {
    score -= 5;
    notes.push(`${Math.round(asset.credit * 100)}% em crédito privado: o risco aqui é calote e remarcação, não vacância`);
  }
  /* Book value per share only falls when the portfolio is written down or paid out
     beyond what it earned. Rated per year, so six filings and twelve compare. */
  if (asset.bookDrift != null && asset.bookDrift <= -BOOK_DRIFT) {
    score -= Math.min(12, Math.round(-asset.bookDrift * 120));
    notes.push(`Valor patrimonial encolhendo ${percent(-asset.bookDrift * 100)} ao ano: a carteira vem sendo remarcada para baixo`);
  }
  if (asset.overdue >= LATE_CREDIT) {
    score -= 8;
    notes.push(`${Math.round(asset.overdue * 100)}% dos títulos já venceram sem receber`);
  }
  if (asset.leverage >= HEAVY_DEBT) {
    score -= 6;
    notes.push(`Alavancado: as obrigações somam ${Math.round(asset.leverage * 100)}% do patrimônio`);
  }
  if (asset.building >= UNDER_WORKS) {
    score -= 4;
    notes.push(`${Math.round(asset.building * 100)}% em obras e terrenos: renda que ainda não existe`);
  }
  if (asset.amortized >= 0.01) {
    notes.push(`Amortizou ${percent(asset.amortized * 100)} das cotas: parte do que entrou é capital de volta`);
  }
  if (asset.holds && asset.holds.fundos >= OUTSOURCED) {
    notes.push('Investe sobretudo em cotas de outros fundos: taxa sobre taxa, e o risco é o de quem está embaixo');
  }
  score = Math.max(0, score);
  if (paid.length < 6) notes.push('Histórico curto: a nota melhora com mais extratos');

  const grade = GRADES.find((g) => score >= g.from);
  return { score, label: grade.label, tone: grade.tone, parts, notes };
}

function summarise() {
  const stamps = [...entries.map((e) => e.date), ...trades.map((t) => t.date)].sort();
  const months = [monthOf(stamps[0]), monthOf(stamps[stamps.length - 1])];
  const current = months[1];
  const grouped = new Map();
  for (const entry of entries) {
    if (!grouped.has(entry.ticker)) grouped.set(entry.ticker, []);
    grouped.get(entry.ticker).push(entry);
  }
  const assets = [...grouped].map(([ticker, own]) => buildAsset(ticker, own, current));
  /* Half of the rating is a comparison, so every asset has to exist before any is rated. */
  assets.forEach((asset) => { asset.rating = rate(asset, assets); });

  return {
    months: monthRange(months[0], current),
    current,
    assets,
  };
}

/* -------------------------------------------------- formatting */

const MONTH_NAMES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const money = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const plain = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const perShare = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const percent = (v) => `${v.toFixed(2).replace('.', ',')}%`;
const monthLabel = (m) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
const dash = '<span class="void">—</span>';
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* Net assets run to billions; the exact reais of a fund's size say nothing here. */
const compact = (v) => (v >= 1e9 ? `R$ ${(v / 1e9).toFixed(1).replace('.', ',')} bi`
  : v >= 1e6 ? `R$ ${Math.round(v / 1e6)} mi`
    : money(v));

const HOLDING_NAMES = {
  cri: 'CRI', lci: 'LCI e LIG', divida: 'debêntures', credito: 'títulos do agronegócio',
  imoveis: 'imóveis', sociedades: 'participações em sociedades', fundos: 'cotas de fundos',
  creditorios: 'cotas de FIDC e FIP', acoes: 'ações',
};
const holdsLabel = (holds) => Object.entries(holds)
  .filter(([, share]) => share >= 0.01)
  .sort((a, b) => b[1] - a[1])
  .map(([name, share]) => `${Math.round(share * 100)}% ${HOLDING_NAMES[name]}`)
  .join(' · ');

function signed(value, digits = 1) {
  if (value == null) return dash;
  const tone = value > 0.05 ? 'up' : value < -0.05 ? 'down' : 'flat';
  const sign = value > 0.05 ? '+' : value < -0.05 ? '−' : '';
  return `<span class="delta delta--${tone}">${sign}${Math.abs(value).toFixed(digits).replace('.', ',')}%</span>`;
}

/* Yield differences are percentage points, not percentages of a percentage. */
function points(value, digits = 2) {
  if (value == null) return dash;
  const tone = value > 0.005 ? 'up' : value < -0.005 ? 'down' : 'flat';
  const sign = value > 0.005 ? '+' : value < -0.005 ? '−' : '';
  return `<span class="delta delta--${tone}">${sign}${Math.abs(value).toFixed(digits).replace('.', ',')} p.p.</span>`;
}

const STATE_LABEL = { ok: 'Em dia', miss: 'Falhou', late: 'Atrasado', stop: 'Interrompido', sold: 'Vendido' };
const STATE_CLASS = {
  ok: 'mark--ok', miss: 'mark--miss', late: 'mark--late', stop: 'mark--stop', sold: 'mark--sold',
};

function stateCell(asset) {
  const detail = asset.state === 'miss' ? ` ${asset.skipped}×`
    : asset.state === 'ok' || asset.state === 'sold' ? ''
      : ` ${asset.gap} ${asset.gap > 1 ? 'meses' : 'mês'}`;
  return `<span class="mark ${STATE_CLASS[asset.state]}">${STATE_LABEL[asset.state]}${detail}</span>`;
}

function ratingCell(asset) {
  const { score, label, tone, notes } = asset.rating;
  return `<span class="grade grade--${tone}" title="${escapeHtml(notes.join(' · '))}">${label}${
    score != null ? `<b>${score}</b>` : ''}</span>`;
}

function sparkline(history) {
  const peak = Math.max(...history.map((m) => m.value));
  const pitch = history.length > 16 ? 4 : 6;
  const bars = history
    .map((m, i) => {
      if (m.skipped) {
        return `<rect class="spark__gap" x="${i * pitch}" y="0" width="${pitch - 2}" height="16" rx="1"><title>${monthLabel(m.month)}: sem pagamento</title></rect>`;
      }
      const height = Math.max(2, Math.round((m.value / peak) * 16));
      return `<rect x="${i * pitch}" y="${16 - height}" width="${pitch - 2}" height="${height}" rx="1"><title>${monthLabel(m.month)}: ${money(m.value)}</title></rect>`;
    })
    .join('');
  return `<svg class="spark" width="${history.length * pitch}" height="16" aria-hidden="true">${bars}</svg>`;
}

/* -------------------------------------------------- rendering */

const $ = (selector) => document.querySelector(selector);
let hintTimer;

function say(message, clearAfter) {
  clearTimeout(hintTimer);
  $('#status').textContent = message;
  if (clearAfter) hintTimer = setTimeout(() => { $('#status').textContent = ''; }, clearAfter);
}

/* A closed position is history: it ranks after everything still held. */
const SORTERS = {
  rating: (a, b) => (b.rating.score ?? -1) - (a.rating.score ?? -1) || b.total - a.total,
  total: (a, b) => b.total - a.total,
  dy: (a, b) => (b.yield ?? -1) - (a.yield ?? -1),
  dyAvg: (a, b) => (b.avgYield ?? -1) - (a.avgYield ?? -1),
  cost: (a, b) => (b.costChange ?? -Infinity) - (a.costChange ?? -Infinity),
  dyChange: (a, b) => (b.dyChange ?? -Infinity) - (a.dyChange ?? -Infinity),
  status: (a, b) => b.gap - a.gap || b.skipped - a.skipped || b.total - a.total,
  ticker: (a, b) => a.ticker.localeCompare(b.ticker),
  segment: (a, b) => (a.segment ?? 'zz').localeCompare(b.segment ?? 'zz') || b.total - a.total,
  size: (a, b) => (b.netWorth ?? -Infinity) - (a.netWorth ?? -Infinity),
};

function renderSummary(assets, months, current) {
  const previous = shiftMonth(current, -1);
  const sum = (month) => assets.reduce((t, a) => t + (a.history.find((m) => m.month === month)?.value ?? 0), 0);

  const total = assets.reduce((t, a) => t + a.total, 0);
  const inMonth = sum(current);
  const inPrevious = sum(previous);
  const average = total / months.length;
  const position = assets.reduce((t, a) => t + (a.position ?? 0), 0);
  const start = assets.reduce((t, a) => {
    const close = a.history[0].close;
    return t + (close && a.shares && !a.sold ? close * a.shares : 0);
  }, 0);
  const invested = assets.reduce((t, a) => t + (a.cost && a.shares && !a.sold ? a.cost * a.shares : 0), 0);
  const alerts = assets.filter((a) => a.state !== 'ok' && a.state !== 'sold').length;
  const closed = assets.filter((a) => a.sold).length;

  const estimated = !assets.some((a) => a.cost && !a.costEstimated);
  const cells = [
    ['Recebido', money(total),
      `${months.length} ${months.length > 1 ? 'meses' : 'mês'} · ${assets.filter((a) => !a.sold).length} ativos${
        closed ? ` · ${closed} vendido${closed > 1 ? 's' : ''}` : ''}`],
    ['Média mensal', money(average), `mediana ${money(median(months.map(sum)))}`],
    [monthLabel(current), money(inMonth), `${signed(inPrevious ? (inMonth / inPrevious - 1) * 100 : null)} vs. ${monthLabel(previous)}`],
    ['Yield do mês', position ? percent((inMonth / position) * 100) : dash,
      position ? `posição ${money(position)}` : 'sem cotação'],
  ];

  if (invested) {
    cells.push(
      ['Investido', money(invested), `posição hoje ${money(position)}${estimated ? ' · custo estimado' : ''}`],
      ['Valorização', money(position - invested), signed((position / invested - 1) * 100)],
      ['Ganho total', money(position - invested + total), `valorização + ${money(total)} de proventos`],
    );
  } else {
    cells.push(['Valorização', start ? signed((position / start - 1) * 100) : dash, `desde ${monthLabel(months[0])}`]);
  }

  cells.push(['Alertas', String(alerts), alerts ? 'sem pagamento no mês' : 'todos em dia']);

  $('#summary').innerHTML = cells
    .map(([term, value, note]) => `<div><dt>${term}</dt><dd>${value}<span>${note}</span></dd></div>`)
    .join('');
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function renderDetail(asset) {
  const facts = [
    `Posição <b>${asset.shares ?? '—'} cotas</b>${asset.position ? ` · <b>${money(asset.position)}</b>` : ''}`,
    asset.price ? `Cotação <b>${money(asset.price)}</b> ${signed(asset.priceChange)} desde ${monthLabel(asset.firstMonth)}` : null,
    `Média mensal <b>${money(asset.average)}</b>`,
    asset.avgYield ? `Yield ao ano <b>${percent(asset.avgYield * 12)}</b>` : null,
    asset.position ? `Retorno da posição em <b>${Math.round(asset.position / asset.average)} meses</b>` : null,
    `Primeiro pagamento <b>${monthLabel(asset.firstMonth)}</b>`,
    asset.name ? `${asset.segment ? `<b>${asset.segment}</b> · ` : ''}${escapeHtml(asset.name)}` : null,
    asset.netWorth ? `Patrimônio líquido <b>${compact(asset.netWorth)}</b>${asset.holders ? ` · ${asset.holders.toLocaleString('pt-BR')} cotistas` : ''} <span class="est" title="Informe mensal entregue à CVM">${monthLabel(asset.filedAt)}</span>` : null,
    asset.priceToBook ? `Valor patrimonial <b>${money(asset.bookValue)}</b> por cota · P/VP <b>${asset.priceToBook.toFixed(2).replace('.', ',')}</b>` : null,
    asset.holds ? `Investe em <b>${holdsLabel(asset.holds)}</b>` : null,
    asset.book ? `Valor patrimonial ${signed(asset.book.change * 100)} em ${asset.book.months} meses` : null,
    asset.leverage ? `Obrigações <b>${Math.round(asset.leverage * 100)}%</b> do patrimônio` : null,
    asset.overdue ? `Títulos vencidos <b>${Math.round(asset.overdue * 100)}%</b> da carteira` : null,
    ...asset.moves.map((m) => `Posição <b>${m.sharesChange > 0 ? '+' : '−'}${Math.abs(m.sharesChange)} cotas</b> entre ${monthLabel(shiftMonth(m.month, -1))} e ${monthLabel(m.month)}`),
  ].filter(Boolean);

  const how = asset.moves.length
    ? 'Posição inicial pela cotação anterior ao primeiro pagamento; cada compra pela cotação da janela em que as cotas mudaram'
    : `Cotação de ${monthLabel(shiftMonth(asset.firstMonth, -1))}: a posição não mudou no período, e compras anteriores ao extrato não constam nele`;
  const mark = asset.costEstimated
    ? ` <span class="est" title="${how}${asset.costPartial ? ' · parte das compras ficou sem cotação' : ''}">estimado</span>`
    : '';
  const costFacts = asset.cost
    ? [
      `Preço médio <b>${money(asset.cost)}</b>${mark} ${signed(asset.costChange)}`,
      asset.gain != null ? `Ganho <b>${money(asset.gain)}</b> · com proventos <b>${money(asset.gain + asset.total)}</b>` : null,
      asset.yieldOnCost ? `Yield sobre custo <b>${percent(asset.yieldOnCost * 12)}</b> ao ano` : null,
    ].filter(Boolean)
    : [];

  const { score, label, notes } = asset.rating;
  const gradeFacts = [`Avaliação <b>${label}</b>${score != null ? ` · ${score}/100` : ''}`, ...notes];

  const rows = asset.history
    .slice()
    .reverse()
    .map((m) => `
      <tr${m.skipped ? ' class="miss"' : ''}>
        <td>${monthLabel(m.month)}</td>
        <td class="n">${m.skipped ? '<span class="void">não pagou</span>' : money(m.value)}</td>
        <td class="n">${m.shares ?? '—'}</td>
        <td class="n">${m.perShare != null ? `R$ ${perShare(m.perShare)}` : dash}</td>
        <td class="n">${m.close != null ? money(m.close) : dash}</td>
        <td class="n">${m.yield != null ? percent(m.yield) : dash}</td>
        <td class="n">${m.skipped ? dash : points(m.dyChange)}</td>
      </tr>`)
    .join('');

  return `
    <tr class="detail">
      <td colspan="99">
        <div class="detail__box">
          <div class="detail__head">${facts.map((f) => `<span>${f}</span>`).join('')}</div>
          <div class="detail__head">
            <label>Ajustar preço médio
              <input class="cost" type="number" min="0" step="0.01" inputmode="decimal"
                value="${costs[asset.ticker] ?? ''}" placeholder="${asset.costEstimate ? plain(asset.costEstimate) : '—'}"
                data-cost="${asset.ticker}" aria-label="Preço médio de compra de ${asset.ticker}">
            </label>
            ${costFacts.map((f) => `<span>${f}</span>`).join('')}
            <label class="check">
              <input type="checkbox" data-sold="${asset.ticker}"${asset.sold ? ' checked' : ''}>
              Posição vendida
            </label>
          </div>
          <div class="detail__head detail__grade">${gradeFacts.map((f) => `<span>${f}</span>`).join('')}</div>
          <table>
            <thead>
              <tr>
                <th scope="col">Mês</th>
                <th scope="col" class="n">Recebido</th>
                <th scope="col" class="n">Cotas</th>
                <th scope="col" class="n">Por cota</th>
                <th scope="col" class="n">Cotação</th>
                <th scope="col" class="n">Yield</th>
                <th scope="col" class="n">DY vs. ant.</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </td>
    </tr>`;
}

function renderAssets(assets) {
  $('#head').innerHTML = `
    <tr>
      <th scope="col">Ticker</th>
      <th scope="col">Tipo</th>
      <th scope="col">Histórico</th>
      <th scope="col" class="n">Cotas</th>
      <th scope="col" class="n">Cotação</th>
      <th scope="col" class="n" title="Cotação contra o preço médio de compra">vs. compra</th>
      <th scope="col" class="n">DY mês</th>
      <th scope="col" class="n" title="Diferença do DY para o mês anterior">DY vs. ant.</th>
      <th scope="col" class="n">DY médio</th>
      <th scope="col" class="n">Recebido</th>
      <th scope="col">Situação</th>
      <th scope="col">Avaliação</th>
    </tr>`;

  $('#rows').innerHTML = assets
    .map((a) => {
      const open = ui.expanded.has(a.ticker);
      const row = `
        <tr class="row${a.sold ? ' row--sold' : ''}" tabindex="0" role="button" aria-expanded="${open}" data-ticker="${a.ticker}">
          <td class="ticker">${a.ticker}</td>
          <td>${a.segment ? `<span title="${escapeHtml(a.name ?? '')}">${a.segment}</span>`
            : `<span class="void" title="${escapeHtml(a.name ?? 'sem classificação')}">—</span>`}</td>
          <td>${sparkline(a.history)}</td>
          <td class="n">${a.shares ?? dash}</td>
          <td class="n">${a.price != null ? money(a.price) : dash}</td>
          <td class="n">${signed(a.costChange)}</td>
          <td class="n">${a.yield != null ? percent(a.yield) : dash}</td>
          <td class="n">${points(a.dyChange)}</td>
          <td class="n">${a.avgYield != null ? percent(a.avgYield) : dash}</td>
          <td class="n">${money(a.total)}</td>
          <td>${stateCell(a)}</td>
          <td>${ratingCell(a)}</td>
        </tr>`;
      return open ? row + renderDetail(a) : row;
    })
    .join('');
}

function renderMonths(assets, months) {
  const cell = (asset, month) => {
    const entry = asset.history.find((m) => m.month === month);
    if (!entry) return '<td class="n void">·</td>';
    if (entry.skipped) return '<td class="n miss" title="sem pagamento">não pagou</td>';
    const title = [
      entry.perShare != null ? `R$ ${perShare(entry.perShare)}/cota` : null,
      entry.yield != null ? percent(entry.yield) : null,
    ].filter(Boolean).join(' · ');
    return `<td class="n" title="${title}">${plain(entry.value)}</td>`;
  };

  $('#head').innerHTML = `
    <tr>
      <th scope="col">Ticker</th>
      ${months.map((m) => `<th scope="col" class="n">${monthLabel(m)}</th>`).join('')}
      <th scope="col" class="n">Total</th>
      <th scope="col" class="n">DY vs. ant.</th>
      <th scope="col" class="n">DY vs. início</th>
      <th scope="col">Situação</th>
    </tr>`;

  const totals = months.map((m) => assets.reduce((t, a) => t + (a.history.find((h) => h.month === m)?.value ?? 0), 0));
  const grand = totals.reduce((t, v) => t + v, 0);
  /* The portfolio yield of a month: what it paid over what it was worth that month. */
  const yields = months.map((m) => {
    let paid = 0;
    let worth = 0;
    for (const asset of assets) {
      const entry = asset.history.find((h) => h.month === m);
      if (!entry || entry.shares == null || entry.close == null) continue;
      paid += entry.value;
      worth += entry.shares * entry.close;
    }
    return worth ? (paid / worth) * 100 : null;
  });
  const priced = yields.filter((v) => v != null);

  $('#rows').innerHTML = assets
    .map((a) => {
      return `
        <tr class="row" tabindex="0" role="button" aria-expanded="${ui.expanded.has(a.ticker)}" data-ticker="${a.ticker}">
          <td class="ticker">${a.ticker}</td>
          ${months.map((m) => cell(a, m)).join('')}
          <td class="n">${plain(a.total)}</td>
          <td class="n">${points(a.dyChange)}</td>
          <td class="n">${points(a.dySince)}</td>
          <td>${stateCell(a)}</td>
        </tr>` + (ui.expanded.has(a.ticker) ? renderDetail(a) : '');
    })
    .join('');

  const notes = months.map((month) => trades.filter((t) => monthOf(t.date) === month));
  const noteRow = notes.some((list) => list.length)
    ? `<tr>
        <th scope="row">Negócios</th>
        ${notes.map((list) => {
          const net = list.reduce((t, n) => t + n.value, 0);
          if (!list.length) return '<td class="n void">·</td>';
          const label = list.map((n) => `nota ${n.note ?? '—'}`).join(', ');
          return `<td class="n ${net < 0 ? 'delta--down' : 'delta--up'}" title="${label}">${plain(net)}</td>`;
        }).join('')}
        <td class="n">${plain(trades.reduce((t, n) => t + n.value, 0))}</td>
        <td colspan="3"><span class="void">compras e vendas não são detalhadas por ticker</span></td>
      </tr>`
    : '';

  $('#foot').innerHTML = noteRow + `
    <tr>
      <th scope="row">Carteira</th>
      ${totals.map((v) => `<td class="n">${plain(v)}</td>`).join('')}
      <td class="n">${plain(grand)}</td>
      <td class="n">${points(priced.length > 1 ? priced[priced.length - 1] - priced[priced.length - 2] : null)}</td>
      <td class="n">${points(priced.length > 1 ? priced[priced.length - 1] - priced[0] : null)}</td>
      <td></td>
    </tr>`;
}

function render() {
  const loaded = entries.length > 0;
  $('#blank').hidden = loaded;
  $('#report').hidden = !loaded;
  $('#sources').textContent = `Extratos (${sources.length})`;
  $('#sourceList').innerHTML = sources
    .map((s) => `<li>${escapeHtml(s.name)} · ${s.count} lançamentos</li>`)
    .join('');
  if (!loaded) { $('#period').textContent = ''; return; }

  const { assets, months, current } = summarise();
  $('#period').textContent = `${monthLabel(months[0])} – ${monthLabel(current)}`;

  const visible = assets
    .filter((a) => ui.kind === 'all' || a.class === ui.kind)
    .filter((a) => a.ticker.includes(ui.query.toUpperCase()))
    .sort((a, b) => (a.sold ? 1 : 0) - (b.sold ? 1 : 0) || SORTERS[ui.sort](a, b));

  renderSummary(visible, months, current);
  $('#foot').innerHTML = '';
  if (ui.view === 'month') renderMonths(visible, months);
  else renderAssets(visible);
}

/* -------------------------------------------------- events */

function toggle(ticker) {
  if (ui.expanded.has(ticker)) ui.expanded.delete(ticker);
  else ui.expanded.add(ticker);
  render();
}

$('#file').addEventListener('change', (event) => {
  ingestFiles([...event.target.files]);
  event.target.value = '';
});

$('#refresh').addEventListener('click', () => loadQuotes(true));

$('#reset').addEventListener('click', () => {
  if (!confirm('Apagar os lançamentos salvos neste navegador?')) return;
  entries = [];
  trades = [];
  sources = [];
  write(STORE.entries, entries);
  write(STORE.trades, trades);
  write(STORE.sources, sources);
  render();
});

$('#rows').addEventListener('click', (event) => {
  if (event.target.matches('input')) return;
  const row = event.target.closest('.row');
  if (row) toggle(row.dataset.ticker);
});

$('#rows').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('.row');
  if (!row || event.target.matches('input')) return;
  event.preventDefault();
  toggle(row.dataset.ticker);
});

$('#rows').addEventListener('change', (event) => {
  const closed = event.target.dataset.sold;
  if (closed) {
    if (event.target.checked) sold.add(closed);
    else sold.delete(closed);
    write(STORE.sold, [...sold]);
    render();
    return;
  }

  const ticker = event.target.dataset.cost;
  if (!ticker) return;
  const value = Number(event.target.value);
  if (value > 0) costs[ticker] = value;
  else delete costs[ticker];
  write(STORE.costs, costs);
  render();
});

$('#views').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.view = button.dataset.view;
  [...event.currentTarget.children].forEach((b) => b.classList.toggle('is-on', b === button));
  render();
});

$('#kinds').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.kind = button.dataset.kind;
  [...event.currentTarget.children].forEach((b) => b.classList.toggle('is-on', b === button));
  render();
});

$('#query').addEventListener('input', (event) => { ui.query = event.target.value.trim(); render(); });
$('#sort').addEventListener('change', (event) => { ui.sort = event.target.value; render(); });

let dragDepth = 0;
addEventListener('dragenter', (event) => {
  if (![...event.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('#drop').hidden = false;
});
addEventListener('dragover', (event) => event.preventDefault());
addEventListener('dragleave', () => { if (--dragDepth <= 0) $('#drop').hidden = true; });
addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  $('#drop').hidden = true;
  ingestFiles([...event.dataTransfer.files]);
});

render();
loadQuotes();
loadFunds();
Promise.all([loadSold(), loadTypes()]).then(render);
ingestFolder().then(() => Promise.all([loadQuotes(), loadFunds()]));
