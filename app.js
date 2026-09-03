/*
 * Reads brokerage statements and exchange order exports (PDF) in the browser: income per
 * ticker on one screen, the crypto ledger on the other. Documents are parsed locally with
 * pdf.js; prices come from the proxy in serve.py. Nothing but the ticker list ever leaves
 * the machine.
 *
 * Both screens run this same file and share what was parsed, so a document dropped on
 * either one lands where its content belongs. The page says which screen it is.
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
  stocks: 'proventos.stocks',
  orders: 'proventos.orders',
  coins: 'proventos.coins',
};
const QUOTE_TTL = 30 * 60 * 1000;
const FUND_TTL = 7 * 24 * 60 * 60 * 1000;  /* the CVM filings are monthly */
const STOCK_TTL = 24 * 60 * 60 * 1000;  /* a balance sheet closes once a quarter */
const SPOT_TTL = 30 * 60 * 1000;

/* Bumped whenever a fetched payload changes shape: a cache filled by an older build
   answers with fields this one reads differently, and it outlives the build by days. */
const SCHEMA = 2;

const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
/* A cache of what the proxies answered, empty unless it was written by this shape. */
const cached = (key) => {
  const box = read(key, null);
  return box && box.schema === SCHEMA ? box : { at: 0, data: {} };
};
const keep = (key, data) => {
  const box = { schema: SCHEMA, at: Date.now(), data };
  write(key, box);
  return box;
};

let entries = read(STORE.entries, []);
let trades = read(STORE.trades, []);
let costs = read(STORE.costs, {});
let sources = read(STORE.sources, []);
let quotes = cached(STORE.quotes);
/* Which positions were closed: the statement shows the income stop, never the reason. */
let sold = new Set(read(STORE.sold, []));
/* Manual segment per ticker, for whatever the name does not reveal. */
let types = read(STORE.types, {});
/* What each fund reported to the CVM: size, book value, shareholders, holdings. */
let funds = cached(STORE.funds);
/* What stands behind a share: sector, size, and the ratios a fund filing has no room for. */
let stocks = cached(STORE.stocks);
/* Spot orders from an exchange export, and the current price of every pair they name. */
let orders = read(STORE.orders, []);
let coins = cached(STORE.coins);
const PAGE = document.body.dataset.page;
const ui = {
  view: PAGE === 'crypto' ? 'positions' : 'asset',
  kind: 'fii', query: '', sort: 'rating', expanded: new Set(),
};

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

/*
 * A spot order export reads one row per order: when it was placed, the pair, the side,
 * what actually filled and what that cost. The pair is never split by hand — the filled
 * amount carries the base asset and the total carries the one that paid for it, which is
 * what later tells a position apart from the money used to buy it.
 */
const ORDER = new RegExp([
  /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}/,          // placed at
  / (\d{5,}) ([A-Z0-9]{5,15})/,                      // order number, pair
  / [A-Za-z ]+ (BUY|SELL) (?:[\d.]+|-)/,             // type, side, price asked
  / [\d.]+[A-Z0-9]{2,10}/,                           // amount asked for
  / (?:(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})|-)/,    // filled at, a dash until it fills
  / ([\d.]+)([A-Z0-9]{2,10}) ([\d.]+)/,              // amount filled, asset, average price
  / ([\d.]+)([A-Z0-9]{2,10}) ([A-Z_]+)$/,            // total, currency, status
].map((part) => part.source).join(''));

/* Headers, legends and page numbers reach here through the same reader; only rows match. */
function parseOrders(lines) {
  return lines
    .map((line) => ORDER.exec(line.replace(/\s+/g, ' ').trim()))
    .filter(Boolean)
    .map((row) => ({
      at: row[5] ?? `${row[1]} 00:00:00`,
      order: row[2],
      pair: row[3],
      side: row[4],
      qty: Number(row[6]),
      asset: row[7],
      price: Number(row[8]),
      total: Number(row[9]),
      money: row[10],
      status: row[11],
    }));
}

/* -------------------------------------------------- ingestion */

const fingerprint = (e) => [e.date, e.kind, e.ticker, e.shares, e.value, e.balance].join('|');
const noteprint = (n) => [n.date, n.note, n.value].join('|');
const orderprint = (o) => [o.order, o.at, o.qty, o.total].join('|');

/* Every document goes through every parser: what a file holds is decided by what matched
   inside it and not by its name, so a statement and an order export can be dropped
   together and land in the right place. */
async function ingest(name, data) {
  const lines = await pdfToLines(data);
  const known = new Set(entries.map(fingerprint));
  const seenNotes = new Set(trades.map(noteprint));
  const seenOrders = new Set(orders.map(orderprint));
  const { income, notes } = parseLines(lines);
  const spot = parseOrders(lines);
  const fresh = income.filter((e) => !known.has(fingerprint(e)));
  const freshOrders = spot.filter((o) => !seenOrders.has(orderprint(o)));

  entries = entries.concat(fresh).sort((a, b) => a.date.localeCompare(b.date));
  trades = trades.concat(notes.filter((n) => !seenNotes.has(noteprint(n))))
    .sort((a, b) => a.date.localeCompare(b.date));
  orders = orders.concat(freshOrders).sort((a, b) => a.at.localeCompare(b.at));
  sources = sources.filter((s) => s.name !== name)
    .concat({ name, count: income.length + spot.length });
  write(STORE.entries, entries);
  write(STORE.trades, trades);
  write(STORE.orders, orders);
  write(STORE.sources, sources);
  return { income: fresh.length, orders: freshOrders.length };
}

/* Both screens read the same files, and each reports what it can actually show. */
const READING = PAGE === 'crypto'
  ? { count: (added) => added.orders, one: 'ordem nova', many: 'ordens novas', none: 'Nenhuma ordem nova' }
  : { count: (added) => added.income, one: 'lançamento novo', many: 'lançamentos novos', none: 'Nenhum lançamento novo' };
const readingLabel = (count) => `${count} ${count === 1 ? READING.one : READING.many}`;

async function ingestFiles(files) {
  let added = 0;
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name)) continue;
    say(`Lendo ${file.name}…`);
    added += READING.count(await ingest(file.name, new Uint8Array(await file.arrayBuffer())));
  }
  render();
  say(added ? readingLabel(added) : READING.none, 4000);
  priceAll();
}

/*
 * pdfs/ tends to get split by source — a folder per broker or exchange — so the index of
 * each sub-directory is read as well. One level down is enough, and a link pointing out of
 * the folder is dropped rather than followed.
 */
async function listPdfs(folder, depth = 0) {
  let listing;
  try {
    const response = await fetch(folder);
    if (!response.ok) return [];
    listing = await response.text();
  } catch { return []; }

  const links = [...new DOMParser().parseFromString(listing, 'text/html').querySelectorAll('a[href]')]
    .map((a) => new URL(a.getAttribute('href'), folder))
    .filter((url) => url.href.startsWith(folder.href));
  const files = links.filter((url) => /\.pdf$/i.test(url.pathname));
  if (depth > 0) return files;
  for (const under of links.filter((url) => url.pathname.endsWith('/'))) {
    files.push(...await listPdfs(under, depth + 1));
  }
  return files;
}

/* Documents dropped in pdfs/ are picked up on load through the directory index. */
async function ingestFolder() {
  let added = 0;
  for (const url of await listPdfs(new URL('pdfs/', location.href))) {
    const name = decodeURIComponent(url.pathname.split('/').pop());
    if (sources.some((s) => s.name === name)) continue;
    say(`Lendo ${name}…`);
    const response = await fetch(url);
    if (!response.ok) continue;
    added += READING.count(await ingest(name, new Uint8Array(await response.arrayBuffer())));
  }
  render();
  if (added) say(readingLabel(added), 4000);
  else say('');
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
    quotes = keep(STORE.quotes, { ...quotes.data, ...(await response.json()) });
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
    funds = keep(STORE.funds, { ...funds.data, ...(await response.json()) });
    render();
  } catch { /* the report works without the filings, minus the size of each fund */ }
}

/* A share files no monthly report; the quote API is where the company behind it is. */
async function loadStocks() {
  const held = new Set(entries.map((e) => e.ticker));
  const tickers = [...held].filter((ticker) => classOf(ticker, held) === 'acao');
  if (!tickers.length) return;

  const stale = Date.now() - stocks.at > STOCK_TTL;
  const missing = tickers.filter((t) => !stocks.data[t]);
  if (!stale && !missing.length) return;

  try {
    const response = await fetch(`api/stocks?tickers=${tickers.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    stocks = keep(STORE.stocks, { ...stocks.data, ...(await response.json()) });
    render();
  } catch { /* dividends and price still rate the share, minus the company */ }
}

/*
 * The exchange that exported the orders also prices them, pair by pair and under the same
 * symbols, so nothing has to guess which of the several coins called TRUMP was traded or
 * how a quote provider happens to spell Ronin this year.
 */
async function loadCoins(force) {
  const pairs = [...new Set(orders.map((o) => o.pair))];
  if (!pairs.length) return;

  const stale = Date.now() - coins.at > SPOT_TTL;
  const missing = pairs.filter((pair) => !coins.data[pair]);
  if (!force && !stale && !missing.length) return;

  try {
    const response = await fetch(`api/crypto?tickers=${pairs.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    coins = keep(STORE.coins, { ...coins.data, ...(await response.json()) });
    render();
  } catch { /* the ledger still closes without today's price, minus what is open */ }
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

/* The quote API names a company's sector in English; these are the names a broker here
   prints on the same company. */
const SECTORS = {
  Utilities: 'Energia e saneamento',
  'Financial Services': 'Financeiro',
  Energy: 'Petróleo e gás',
  'Basic Materials': 'Materiais básicos',
  Industrials: 'Bens industriais',
  'Consumer Cyclical': 'Consumo cíclico',
  'Consumer Defensive': 'Consumo não cíclico',
  Healthcare: 'Saúde',
  Technology: 'Tecnologia',
  'Communication Services': 'Comunicações',
  'Real Estate': 'Imobiliário',
};

/*
 * A ticker ending in 11 is a fund and everything else a company — except a subscription
 * receipt, which trades under the fund's own root while the offer is open. Rating one as
 * if it were a company would compare a receipt with Itaúsa.
 */
const RECEIPT = /^([A-Z]{4})1[2-9]$/;

function classOf(ticker, held) {
  if (/11$/.test(ticker)) return 'fii';
  const receipt = RECEIPT.exec(ticker);
  return receipt && held.has(`${receipt[1]}11`) ? 'fii' : 'acao';
}

function segmentOf(ticker, quote) {
  if (types[ticker]) return types[ticker];
  const name = quote.name || '';
  const industry = quote.industry || '';
  return (SEGMENTS.find((rule) => rule.match.test(name))
    || INDUSTRIES.find((rule) => rule.match.test(industry)) || {}).type ?? null;
}

function sectorOf(ticker, stock) {
  return types[ticker] ?? SECTORS[stock.sector] ?? stock.sector ?? 'Ação';
}

/*
 * How often the asset pays. A FII pays every month; a company pays when its board
 * decides to, usually four times a year, and the two quiet months in between are not
 * missed payments. The statement is too short a window to tell: five years of declared
 * dividends are not.
 */
function cadenceOf(months, fallback) {
  const gaps = months.slice(1)
    .map((month, index) => monthsBetween(month, months[index]))
    .filter((gap) => gap > 0);
  if (gaps.length < 2) return fallback;
  return Math.min(12, Math.max(1, Math.round(median(gaps))));
}

/* The dividends the quote API declares, which reach back years before the statements do. */
function dividendRun(dividends, current) {
  const months = Object.keys(dividends).sort().filter((month) => month <= current);
  if (!months.length) return null;
  const back = (count) => shiftMonth(current, -count);
  const between = (from, to) => months.filter((month) => month > from && month <= to)
    .reduce((total, month) => total + dividends[month], 0);

  const year = between(back(12), current);
  const earlier = between(back(24), back(12));
  return {
    dividends,
    months,
    last: months[months.length - 1],
    year,
    growth: earlier > 0 && year > 0 ? year / earlier - 1 : null,
    paid: months.filter((month) => month > back(36)).length,
  };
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

function buildAsset(ticker, own, current, held) {
  const quote = quotes.data[ticker] || {};
  const fund = funds.data[ticker] || {};
  const stock = stocks.data[ticker] || {};
  const closes = quote.closes || {};
  const price = quote.price ?? null;
  const kind = classOf(ticker, held);
  const run = dividendRun(quote.dividends || {}, current);
  /* Three years of schedule, not five: a company that used to pay twice a year and now
     pays quarterly is a quarterly payer. */
  const cadence = cadenceOf((run?.months ?? []).filter((month) => month > shiftMonth(current, -36)),
    kind === 'fii' ? 1 : 3);

  const paid = new Map();
  for (const entry of own) {
    const month = monthOf(entry.date);
    const bucket = paid.get(month) ?? { month, value: 0, shares: null };
    bucket.value += entry.value;
    if (entry.shares != null) bucket.shares = Math.max(bucket.shares ?? 0, entry.shares);
    paid.set(month, bucket);
  }

  const first = [...paid.keys()].sort()[0];
  const history = monthRange(first, current)
    .map((month) => paid.get(month) ?? { month, value: 0, shares: null });
  /* A quiet month is a defect only for an asset that pays every month. */
  history.forEach((month) => {
    month.paid = month.value > 0;
    month.skipped = !month.paid && cadence === 1;
  });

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
    month.perShare = month.shares && month.paid ? month.value / month.shares : null;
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

  const payments = history.filter((m) => m.paid);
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

  /* A year of payments over today's price: the only footing on which a fund paying every
     month and a company paying every quarter can be compared. */
  const perYear = kind === 'fii' ? (avgPerShare != null ? avgPerShare * 12 : null) : (run?.year || null);
  const declared = stock.dividendYield ? stock.dividendYield * 100 : null;
  const runYield = perYear && price ? (perYear / price) * 100 : declared;

  return {
    ticker,
    history,
    class: kind,
    cadence,
    name: quote.name ?? null,
    segment: kind === 'fii'
      ? (RECEIPT.test(ticker) ? 'Subscrição' : segmentOf(ticker, quote))
      : sectorOf(ticker, stock),
    industry: stock.industry ?? null,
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
    marketCap: stock.marketCap ?? null,
    payout: stock.payout ?? null,
    earnings: stock.earnings ?? null,
    roe: stock.returnOnEquity ?? null,
    margin: stock.margin ?? null,
    debt: stock.debt ?? null,
    revenueGrowth: stock.revenueGrowth ?? null,
    earningsGrowth: stock.earningsGrowth ?? null,
    /* Both classes report one, from different books: the CVM filing for a fund, the
       company's own balance sheet for a share. */
    priceToBook: kind === 'fii'
      ? (price != null && fund.bookValue ? price / fund.bookValue : null)
      : (stock.priceToBook ?? null),
    run,
    runYield,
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
    /* Measured against the asset's own schedule: two quiet months is a stopped FII and
       a quarterly company that is not due yet. */
    state: closed ? 'sold'
      : gap > cadence * 2 ? 'stop'
        : gap > cadence ? 'late'
          : skipped ? 'miss' : 'ok',
    priceChange: price && startClose ? (price / startClose - 1) * 100 : null,
    cost,
    costEstimate: estimate?.price ?? null,
    costEstimated: costs[ticker] == null && estimate != null,
    costPartial: estimate ? !estimate.priced : false,
    costChange: price && cost ? (price / cost - 1) * 100 : null,
    yieldOnCost: perYear && cost ? (perYear / cost) * 100 : null,
    gain: price && cost && last.shares && !closed ? (price - cost) * last.shares : null,
  };
}

/*
 * A mechanical read of the evidence at hand: how reliably the asset paid, how much it
 * pays per real invested, where the payment is heading, how the price moved while it
 * paid, and how big the thing behind it is. For a fund the balance sheet comes from its
 * CVM filing; for a share, from the company's own figures.
 *
 * Income and entry price are scored half against a fixed band and half against the rest
 * of the portfolio. The band alone flattens everything (Brazilian FIIs cluster near 1%
 * a month, and a market-wide drop makes every entry look cheap); the ranking alone would
 * always crown someone, however weak the whole set is.
 *
 * Yield is annual for both classes: a fund paying every month and a company paying every
 * quarter have no other common footing.
 */
const RATING = {
  fii: { regular: 0.30, income: 0.25, trend: 0.17, entry: 0.13, size: 0.15, band: [8.4, 16.8], high: 19.2 },
  acao: { regular: 0.12, income: 0.28, trend: 0.15, entry: 0.15, size: 0.10, quality: 0.20, band: [3, 10], high: 15 },
};
const PART_NAMES = {
  regular: 'Regularidade', income: 'Renda', trend: 'Tendência',
  entry: 'Entrada', size: 'Porte', quality: 'Qualidade',
};
/* What each part reads, per class, for the page that explains the note. */
const PART_ABOUT = {
  regular: ['meses pagos, falhas e tempo desde o último pagamento',
    'pagamentos feitos contra os que a frequência do papel prevê'],
  income: ['DY médio do período, anualizado', 'dividendos de 12 meses sobre a cotação'],
  trend: ['último rendimento por cota contra a média dos anteriores',
    'dividendos de 12 meses contra os 12 anteriores'],
  entry: ['cotação hoje contra o primeiro mês do extrato',
    'cotação hoje contra o primeiro mês do extrato'],
  size: ['patrimônio líquido do informe da CVM, em escala logarítmica',
    'valor de mercado, em escala logarítmica'],
  quality: [null, 'retorno sobre o patrimônio, margem líquida e payout'],
};
const SMALL_FUND = 100e6;
const SMALL_CAP = 2e9;
const DEEP_DISCOUNT = 0.7;
/* Thresholds for what the fund holds: past these, the risk is worth naming. */
const HEAVY_CREDIT = 0.7;
const HEAVY_DEBT = 0.25;
const LATE_CREDIT = 0.05;
const BOOK_DRIFT = 0.03;
const UNDER_WORKS = 0.25;
const OUTSOURCED = 0.5;
/* And for a company: debt against equity, and years of profit already in the price. */
const HEAVY_LOAN = 1.5;
const RICH_PRICE = 20;
const PROFIT_DROP = -0.2;
/* Everything a fund lends: it defaults, it is repriced, it does not empty out. */
const CREDIT = ['cri', 'lci', 'divida', 'credito', 'creditorios'];
const shareOf = (holds, keys) => keys.reduce((sum, key) => sum + (holds[key] ?? 0), 0);
const GRADES = [
  { from: 70, label: 'Reforçar', tone: 'ok' },
  { from: 52, label: 'Manter', tone: 'hold' },
  { from: 35, label: 'Observar', tone: 'watch' },
  { from: -1, label: 'Evitar', tone: 'bad' },
];
/* The risks the note discounts, with what triggers each one. */
const PENALTIES = () => [
  ['fii', 'Crédito privado concentrado', `carteira com ${pct(HEAVY_CREDIT)} ou mais em títulos`, '−5'],
  ['fii', 'Valor patrimonial encolhendo', `queda de ${pct(BOOK_DRIFT)} ao ano ou mais`, 'até −12'],
  ['fii', 'Títulos vencidos', `${pct(LATE_CREDIT)} ou mais da carteira vencida sem receber`, '−8'],
  ['fii', 'Alavancagem', `obrigações em ${pct(HEAVY_DEBT)} ou mais do patrimônio`, '−6'],
  ['fii', 'Obras e terrenos', `${pct(UNDER_WORKS)} ou mais do investido`, '−4'],
  ['acao', 'Payout acima do lucro', 'distribui mais do que lucrou em 12 meses', '−8'],
  ['acao', 'Prejuízo', 'margem líquida negativa em 12 meses', '−10'],
  ['acao', 'Dívida alta', `${pct(HEAVY_LOAN)} ou mais do patrimônio`, '−6'],
  ['acao', 'Lucro caindo', `${plainSigned(PROFIT_DROP * 100, 0)} ou pior contra um ano antes`, '−4'],
  ['acao', 'Preço cheio', `P/L acima de ${RICH_PRICE}`, '−3'],
  ['', 'Renda fora da faixa', 'acima do teto da classe', '−10'],
];
/* Ceilings: no discount, the note simply cannot pass these while the fact holds. */
const CEILINGS = () => [
  ['', 'Pagamento fora do padrão', 'atraso ou interrupção contra a própria frequência', '45'],
  ['fii', 'Patrimônio pequeno', `menos de ${compact(SMALL_FUND)}`, '65'],
  ['fii', 'Desconto profundo', `cotação abaixo de ${pct(DEEP_DISCOUNT)} do valor patrimonial`, '65'],
  ['acao', 'Empresa pequena', `valor de mercado abaixo de ${compact(SMALL_CAP)}`, '70'],
];

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const inBand = ([low, high], value) => clamp01((value - low) / (high - low));

/* Position of a value among its peers, 0 for the worst and 1 for the best. */
function rankOf(values, value) {
  if (values.length < 2) return 0.5;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.indexOf(value) / (sorted.length - 1);
}

/*
 * A fund is judged on the statement, which holds every month it paid. A company's
 * schedule does not fit in a quarter of statements, so it is judged on the dividends
 * the quote API declares — and four of them are the minimum worth reading.
 */
function scorable(asset) {
  if (asset.sold || asset.runYield == null) return false;
  if (asset.class === 'fii') {
    return asset.history.filter((m) => m.paid && m.perShare != null).length >= 3;
  }
  return (asset.run?.paid ?? 0) >= 4;
}

/* Net assets on a log scale: R$50 mi is a fund that a single default moves, R$2 bi is not. */
const sizeScore = (netWorth) => clamp01((Math.log10(netWorth) - 7.7) / 1.6);
/* The same for a company, three decades up: R$1 bi is a small cap, R$200 bi is Itaú. */
const capScore = (marketCap) => clamp01((Math.log10(marketCap) - 9) / 2.3);

function trendOf(asset) {
  const paid = asset.history.filter((m) => m.paid && m.perShare != null);
  const earlier = paid.slice(0, -1);
  const baseline = earlier.reduce((sum, m) => sum + m.perShare, 0) / earlier.length;
  return paid[paid.length - 1].perShare / baseline;
}

/*
 * Every measurement is reported the same way: what it is, what it reads, and whether
 * that reads well, badly or in between. The note, the expanded row and the analysis
 * page all render these, so none of them invents its own verdict.
 */
const fact = (label, value, tone = 'none') => ({ label, value, tone });
const flag = (tone, text, cost = 0, cap = null) => ({ tone, text, cost, cap });
const partTone = (value) => (value == null ? 'none' : value >= 0.62 ? 'good' : value >= 0.38 ? 'mid' : 'bad');
const toneAbove = (value, good, bad) => (value == null ? 'none' : value >= good ? 'good' : value <= bad ? 'bad' : 'mid');
const toneBelow = (value, good, bad) => (value == null ? 'none' : value <= good ? 'good' : value >= bad ? 'bad' : 'mid');
const yieldTone = (asset, parts) => (asset.runYield > RATING[asset.class].high ? 'mid' : partTone(parts.income));

/* Both classes are priced the same way: what the income costs, and what the entry cost. */
function marketParts(asset, peers) {
  const rule = RATING[asset.class];
  return {
    income: (inBand(rule.band, asset.runYield) + rankOf(peers.map((a) => a.runYield), asset.runYield)) / 2,
    /* Income being equal, a price that fell is a cheaper entry than one that ran up. */
    entry: (clamp01(0.5 - (asset.priceChange ?? 0) / 20)
      + rankOf(peers.map((a) => -(a.priceChange ?? 0)), -(asset.priceChange ?? 0))) / 2,
  };
}

function readFund(asset, peers) {
  const paid = asset.history.filter((m) => m.paid);
  const trend = trendOf(asset);
  const parts = {
    regular: clamp01(1 - asset.skipped * 0.35 - Math.max(0, asset.gap - asset.cadence) * 0.5),
    /* A third more per share is as good as this gets; a third less, as bad. */
    trend: clamp01(0.5 + (trend - 1) * 1.5),
    ...marketParts(asset, peers),
    size: asset.netWorth ? sizeScore(asset.netWorth) : null,
  };

  const months = `${asset.history.length} ${asset.history.length === 1 ? 'mês' : 'meses'}`;
  const facts = [
    fact('Regularidade', `${paid.length} de ${months}${asset.skipped ? ` · ${asset.skipped} sem pagamento` : ' · sem falhas'}`, partTone(parts.regular)),
    fact('Renda', `${percent(asset.avgYield)} ao mês · ${percent(asset.runYield)} ao ano`, yieldTone(asset, parts)),
    fact('Tendência', `rendimento por cota ${plainSigned((trend - 1) * 100)} contra a média anterior`, partTone(parts.trend)),
    fact('Entrada', `cotação ${plainSigned(asset.priceChange)} desde ${monthLabel(asset.firstMonth)}`, partTone(parts.entry)),
    asset.netWorth
      ? fact('Porte', `${compact(asset.netWorth)}${asset.holders ? ` · ${asset.holders.toLocaleString('pt-BR')} cotistas` : ''} · informe de ${monthLabel(asset.filedAt)}`, partTone(parts.size))
      : fact('Porte', 'sem informe da CVM', 'none'),
    asset.holds ? fact('Carteira', holdsLabel(asset.holds), mixTone(asset)) : null,
    asset.priceToBook
      ? fact('P/VP', `${ratio(asset.priceToBook)} · valor patrimonial de ${money(asset.bookValue)} por cota`, bookTone(asset.priceToBook))
      : null,
    asset.bookDrift != null
      ? fact('Valor patrimonial', `${plainSigned(asset.book.change * 100)} em ${asset.book.months} meses · ${plainSigned(asset.bookDrift * 100)} ao ano`, toneAbove(asset.bookDrift, 0.005, -BOOK_DRIFT))
      : null,
    asset.leverage != null
      ? fact('Alavancagem', `obrigações em ${pct(asset.leverage)} do patrimônio`, toneBelow(asset.leverage, 0.05, HEAVY_DEBT))
      : null,
    asset.building >= 0.005
      ? fact('Obras', `${pct(asset.building)} do investido em obras e terrenos`, toneBelow(asset.building, 0.02, UNDER_WORKS))
      : null,
    /* Nothing overdue is worth saying only about a fund that lends. */
    asset.overdue != null && (asset.overdue >= 0.005 || asset.credit >= 0.1)
      ? fact('Vencidos', `${pct(asset.overdue)} da carteira venceu sem receber`, toneBelow(asset.overdue, 0.005, LATE_CREDIT))
      : null,
    asset.amortized >= 0.01 ? fact('Amortização', `${percent(asset.amortized * 100)} das cotas devolvidas`, 'mid') : null,
  ];

  const flags = [
    /* A fund this small is one default or one lawsuit away from being another fund. */
    asset.netWorth && asset.netWorth < SMALL_FUND
      ? flag('mid', 'Patrimônio pequeno: menos liquidez, mais concentração e custo fixo maior por cota', 0, 65)
      : null,
    /* Book value is what the fund says its assets are worth; a price this far below it
       is the market saying the paper will not be paid in full. */
    asset.priceToBook && asset.priceToBook < DEEP_DISCOUNT
      ? flag('bad', 'Cotação bem abaixo do valor patrimonial: o mercado desconta a carteira declarada', 0, 65)
      : null,
    /* What a fund holds is what can go wrong with it: a loan defaults, a building
       empties, an unfinished one has no tenant yet. */
    asset.credit >= HEAVY_CREDIT
      ? flag('mid', `${pct(asset.credit)} em crédito privado: o risco aqui é calote e remarcação, não vacância`, 5)
      : null,
    /* Book value per share only falls when the portfolio is written down or paid out
       beyond what it earned. Rated per year, so six filings and twelve compare. */
    asset.bookDrift != null && asset.bookDrift <= -BOOK_DRIFT
      ? flag('bad', `Valor patrimonial encolhendo ${percent(-asset.bookDrift * 100)} ao ano: a carteira vem sendo remarcada para baixo`, Math.min(12, Math.round(-asset.bookDrift * 120)))
      : null,
    asset.overdue >= LATE_CREDIT
      ? flag('bad', `${pct(asset.overdue)} dos títulos já venceram sem receber`, 8)
      : null,
    asset.leverage >= HEAVY_DEBT
      ? flag('bad', `Alavancado: as obrigações somam ${pct(asset.leverage)} do patrimônio`, 6)
      : null,
    asset.building >= UNDER_WORKS
      ? flag('mid', `${pct(asset.building)} em obras e terrenos: renda que ainda não existe`, 4)
      : null,
    asset.amortized >= 0.01
      ? flag('mid', `Amortizou ${percent(asset.amortized * 100)} das cotas: parte do que entrou é capital de volta`)
      : null,
    asset.holds && asset.holds.fundos >= OUTSOURCED
      ? flag('mid', 'Investe sobretudo em cotas de outros fundos: taxa sobre taxa, e o risco é o de quem está embaixo')
      : null,
    !asset.netWorth ? flag('none', 'Sem informe da CVM: porte e carteira ficaram fora da nota') : null,
    asset.history.filter((m) => m.paid).length < 6
      ? flag('none', 'Histórico curto: a nota melhora com mais extratos')
      : null,
  ];

  return { parts, facts, flags };
}

function readStock(asset, peers) {
  const run = asset.run;
  /* What three years of this schedule should have produced. */
  const due = Math.max(1, Math.round(36 / asset.cadence));
  const quality = [
    asset.roe != null ? inBand([0.05, 0.25], asset.roe) : null,
    asset.margin != null && asset.margin <= 1 ? inBand([0.02, 0.20], asset.margin) : null,
    /* A dividend paid out of profit repeats; one paid past it is borrowed. */
    asset.payout != null ? (asset.payout <= 0.8 ? 1 : clamp01((1.3 - asset.payout) / 0.5)) : null,
  ].filter((value) => value != null);

  const parts = {
    regular: clamp01(Math.min(1, run.paid / due) - Math.max(0, asset.gap - asset.cadence) * 0.25),
    trend: run.growth != null ? clamp01(0.5 + run.growth * 2.5) : null,
    ...marketParts(asset, peers),
    size: asset.marketCap ? capScore(asset.marketCap) : null,
    quality: quality.length ? quality.reduce((sum, value) => sum + value, 0) / quality.length : null,
  };

  const facts = [
    fact('Setor', [asset.segment, asset.industry].filter(Boolean).join(' · ') || 'não informado'),
    fact('Pagamentos', `${cadenceName(asset.cadence)} · ${run.paid} nos últimos 3 anos`, partTone(parts.regular)),
    fact('Renda', `${percent(asset.runYield)} ao ano${run.year ? ` · ${money(run.year)} por ação em 12 meses` : ''}`, yieldTone(asset, parts)),
    fact('Tendência', run.growth != null
      ? `dividendos ${plainSigned(run.growth * 100)} contra os 12 meses anteriores`
      : 'sem 24 meses de dividendos para comparar', partTone(parts.trend)),
    fact('Entrada', `cotação ${plainSigned(asset.priceChange)} desde ${monthLabel(asset.firstMonth)}`, partTone(parts.entry)),
    asset.marketCap ? fact('Valor de mercado', compact(asset.marketCap), partTone(parts.size)) : null,
    asset.earnings != null
      ? fact('P/L', asset.earnings > 0
        ? `${ratio(asset.earnings)} · ${pct(1 / asset.earnings)} de lucro sobre o preço`
        : 'sem lucro nos últimos 12 meses', asset.earnings <= 0 ? 'bad' : toneBelow(asset.earnings, 12, RICH_PRICE))
      : null,
    asset.priceToBook ? fact('P/VP', ratio(asset.priceToBook), toneBelow(asset.priceToBook, 1.5, 3)) : null,
    asset.payout != null
      ? fact('Payout', `${pct(asset.payout)} do lucro distribuído`, toneBelow(asset.payout, 0.7, 1))
      : null,
    asset.roe != null
      ? fact('Retorno sobre patrimônio', pct(asset.roe), toneAbove(asset.roe, 0.15, 0.08))
      : null,
    asset.margin != null
      ? fact('Margem líquida', pct(asset.margin), asset.margin > 1 ? 'none' : toneAbove(asset.margin, 0.10, 0.03))
      : null,
    asset.debt != null ? fact('Dívida', `${pct(asset.debt)} do patrimônio`, toneBelow(asset.debt, 0.5, HEAVY_LOAN)) : null,
    asset.revenueGrowth != null || asset.earningsGrowth != null
      ? fact('Crescimento', `receita ${plainSigned((asset.revenueGrowth ?? 0) * 100)} · lucro ${plainSigned((asset.earningsGrowth ?? 0) * 100)}`,
        asset.earningsGrowth != null ? toneAbove(asset.earningsGrowth, 0.05, PROFIT_DROP) : 'none')
      : null,
  ];

  const flags = [
    asset.payout > 1
      ? flag('bad', `Distribui ${pct(asset.payout)} do lucro: o dividendo está saindo do caixa ou da dívida`, 8)
      : null,
    asset.margin != null && asset.margin < 0
      ? flag('bad', 'Prejuízo nos últimos 12 meses: não há lucro de onde tirar dividendo', 10)
      : null,
    asset.debt > HEAVY_LOAN
      ? flag('bad', `Dívida em ${pct(asset.debt)} do patrimônio: os juros vêm antes do acionista`, 6)
      : null,
    asset.earningsGrowth != null && asset.earningsGrowth <= PROFIT_DROP
      ? flag('mid', `Lucro ${plainSigned(asset.earningsGrowth * 100)} contra um ano antes`, 4)
      : null,
    asset.earnings > RICH_PRICE
      ? flag('mid', `P/L de ${ratio(asset.earnings)}: o preço já cobra muitos anos de lucro`, 3)
      : null,
    asset.marketCap && asset.marketCap < SMALL_CAP
      ? flag('mid', 'Empresa pequena na bolsa: menos liquidez e mais oscilação no caminho', 0, 70)
      : null,
    !asset.marketCap
      ? flag('none', 'Sem os números da empresa: a nota olhou só dividendos e cotação')
      : null,
  ];

  return { parts, facts, flags };
}

function rate(asset, portfolio) {
  const rule = RATING[asset.class];

  if (asset.sold) {
    return {
      score: null,
      label: 'Vendido',
      tone: 'none',
      facts: [],
      flags: [],
      notes: [`Posição encerrada · recebeu ${money(asset.total)} enquanto durou`],
    };
  }

  if (!scorable(asset)) {
    const paid = asset.history.filter((m) => m.paid).length;
    return {
      score: null,
      label: 'Poucos dados',
      tone: 'none',
      facts: [],
      flags: [],
      notes: [`${paid} pagamento${paid === 1 ? '' : 's'} com cotação e quantidade no período`,
        'Adicione extratos de períodos anteriores para avaliar'],
    };
  }

  const peers = portfolio.filter((a) => a.class === asset.class && scorable(a));
  const read = asset.class === 'fii' ? readFund(asset, peers) : readStock(asset, peers);
  const facts = read.facts.filter(Boolean);
  const flags = read.flags.filter(Boolean);
  const { parts } = read;

  /* A part with nothing behind it — no filing, no company figures — hands its weight to
     the rest instead of scoring zero. */
  const weighed = Object.keys(parts).filter((key) => rule[key] > 0 && parts[key] != null);
  const total = weighed.reduce((sum, key) => sum + rule[key], 0);
  let score = Math.round(100 * weighed.reduce((sum, key) => sum + parts[key] * rule[key], 0) / total);

  /* A yield this far above the pack is usually capital coming back, not income. */
  if (asset.runYield > rule.high) {
    flags.push(flag('mid', 'Renda acima do usual: verificar se não é devolução de capital', 10));
  }
  if (asset.state !== 'ok') {
    flags.push(flag('bad', `${asset.gap} ${asset.gap > 1 ? 'meses' : 'mês'} desde o último pagamento, e paga ${cadenceName(asset.cadence)}: confirmar se houve venda ou suspensão`, 0, 45));
  }

  score = Math.max(0, flags.reduce((value, item) => value - item.cost, score));
  score = flags.reduce((value, item) => (item.cap == null ? value : Math.min(value, item.cap)), score);

  const grade = GRADES.find((g) => score >= g.from);
  return {
    score,
    label: grade.label,
    tone: grade.tone,
    parts,
    facts,
    flags,
    notes: [...facts.map((item) => `${item.label}: ${item.value}`), ...flags.map((item) => item.text)],
  };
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
  const held = new Set(grouped.keys());
  const assets = [...grouped].map(([ticker, own]) => buildAsset(ticker, own, current, held));
  /* Half of the rating is a comparison, so every asset has to exist before any is rated. */
  assets.forEach((asset) => { asset.rating = rate(asset, assets); });

  return {
    months: monthRange(months[0], current),
    current,
    assets,
  };
}

/* -------------------------------------------------- crypto */

/*
 * The orders are replayed in the sequence they executed, at average cost, the same way a
 * share position is: a buy adds to the quantity and to the cost, a sale realises the
 * difference against the unit cost and leaves the remaining cost where it was. Sorting by
 * timestamp instead of by day matters — a sale filled minutes after its own buy would
 * otherwise be booked first and leave cost sitting under an empty position.
 */
function replayOrders() {
  const filled = orders
    .filter((order) => order.status === 'FILLED' && order.qty > 0)
    .slice()
    .sort((a, b) => a.at.localeCompare(b.at));

  const held = new Map();
  const bookOf = (order) => {
    if (!held.has(order.asset)) {
      held.set(order.asset, {
        asset: order.asset, pair: order.pair, money: order.money,
        qty: 0, cost: 0, realized: 0, buys: 0, sells: 0, trades: 0,
        since: order.at.slice(0, 10), until: order.at.slice(0, 10),
      });
    }
    return held.get(order.asset);
  };

  for (const order of filled) {
    const book = bookOf(order);
    book.trades += 1;
    book.until = order.at.slice(0, 10);
    if (order.side === 'BUY') {
      book.buys += 1;
      book.qty += order.qty;
      book.cost += order.total;
      continue;
    }
    const unit = book.qty > 0 ? book.cost / book.qty : 0;
    const out = Math.min(order.qty, book.qty);
    book.sells += 1;
    book.realized += order.total - unit * out;
    book.qty -= out;
    book.cost -= unit * out;
  }

  /* Whatever pays for a trade is money, not a position: the coins are bought with USDT and
     the USDT itself with reais. What never appears on the paying side is what is held. */
  return { held, filled, monies: new Set(filled.map((order) => order.money)) };
}

function cryptoBook() {
  const { held, filled, monies } = replayOrders();
  const priceOf = (pair) => coins.data[pair]?.price ?? null;

  const positions = [...held.values()]
    .filter((book) => !monies.has(book.asset))
    .map((book) => {
      const price = priceOf(book.pair);
      const value = price != null && book.qty > 0 ? book.qty * price : null;
      const unrealized = value != null ? value - book.cost : null;
      return {
        ...book,
        price,
        value,
        unrealized,
        unit: book.qty > 0 ? book.cost / book.qty : null,
        result: book.realized + (unrealized ?? 0),
      };
    })
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || b.result - a.result);

  const open = positions.filter((book) => book.qty > 0);
  const priced = open.filter((book) => book.value != null);
  const unrealized = priced.length ? priced.reduce((t, b) => t + b.unrealized, 0) : null;
  const realized = positions.reduce((t, b) => t + b.realized, 0);
  /* Money bought with money: the rate paid for it is a result of its own, settled before
     a single coin was picked, and it is measured against the rate of today. */
  const bridge = [...held.values()].find((book) => monies.has(book.asset) && book.qty > 0);
  const rate = bridge ? priceOf(bridge.pair) : null;
  const paid = bridge ? bridge.cost / bridge.qty : null;

  return {
    positions,
    holding: open.length,
    money: positions[0]?.money ?? null,
    cost: open.reduce((t, b) => t + b.cost, 0),
    value: priced.reduce((t, b) => t + b.value, 0),
    partial: priced.length !== open.length,
    unrealized,
    realized,
    result: realized + (unrealized ?? 0),
    rate,
    paid,
    bought: bridge ? bridge.qty : null,
    entered: bridge ? bridge.cost : null,
    exchange: bridge && rate != null ? bridge.qty * (rate - paid) : null,
    trades: filled.length,
    canceled: orders.length - filled.length,
    since: filled.length ? filled[0].at.slice(0, 10) : null,
    until: filled.length ? filled[filled.length - 1].at.slice(0, 10) : null,
    recent: filled.slice(-12).reverse(),
  };
}

/* -------------------------------------------------- formatting */

const MONTH_NAMES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const money = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const plain = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const perShare = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const percent = (v) => `${v.toFixed(2).replace('.', ',')}%`;
/* Shares of a whole — payout, leverage, a slice of the portfolio — read as round numbers. */
const pct = (v) => `${Math.round(v * 100)}%`;
const ratio = (v) => v.toFixed(2).replace('.', ',');
const capitalise = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const monthLabel = (m) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
/* The signed variant of percent, for text that carries its own colour. */
const plainSigned = (v, digits = 1) => (v == null ? '—'
  : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits).replace('.', ',')}%`);
const CADENCE_NAMES = { 1: 'todo mês', 2: 'a cada dois meses', 3: 'a cada trimestre', 6: 'a cada semestre', 12: 'uma vez por ano' };
const cadenceName = (months) => CADENCE_NAMES[months] ?? `a cada ${months} meses`;
/* A coin amount runs from nine hundred thousand PEPE to a hundredth of a BTC, so the
   decimals follow the size of the number instead of being fixed at two. */
const amount = (v) => v.toLocaleString('pt-BR', { maximumFractionDigits: v >= 1000 ? 2 : v >= 1 ? 4 : 8 });
const quoted = (v) => v.toLocaleString('pt-BR',
  { minimumFractionDigits: 2, maximumFractionDigits: v >= 1 ? 2 : v >= 0.01 ? 4 : 8 });
const dayLabel = (iso) => iso.split('-').reverse().join('/');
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
/* Read left to right, from what is lent to what is owned. */
const MIX_ORDER = ['cri', 'lci', 'divida', 'credito', 'creditorios', 'imoveis', 'sociedades', 'fundos', 'acoes'];
const holdsLabel = (holds) => Object.entries(holds)
  .filter(([name, share]) => share >= 0.01 && HOLDING_NAMES[name])
  .sort((a, b) => b[1] - a[1])
  .map(([name, share]) => `${pct(share)} ${HOLDING_NAMES[name]}`)
  .join(' · ');

function signed(value, digits = 1) {
  if (value == null) return dash;
  const tone = value > 0.05 ? 'up' : value < -0.05 ? 'down' : 'flat';
  const sign = value > 0.05 ? '+' : value < -0.05 ? '−' : '';
  return `<span class="delta delta--${tone}">${sign}${Math.abs(value).toFixed(digits).replace('.', ',')}%</span>`;
}

/* A result carries its own sign and colour, as a percentage does. */
function signedMoney(value, format = money) {
  if (value == null) return dash;
  const tone = value > 0 ? 'up' : value < 0 ? 'down' : 'flat';
  return `<span class="delta delta--${tone}">${
    value > 0 ? '+' : value < 0 ? '−' : ''}${format(Math.abs(value))}</span>`;
}

const bookTone = (value) => (value < DEEP_DISCOUNT || value > 1.2 ? 'bad' : value <= 1.02 ? 'good' : 'mid');
const mixTone = (asset) => (asset.credit >= HEAVY_CREDIT || asset.holds.fundos >= OUTSOURCED ? 'mid' : 'good');

/* What the fund declares it holds, as a single bar plus its legend. Slices below half a
   percent are rounding noise and would render thinner than the gap between them. */
function mixBar(holds) {
  const slices = MIX_ORDER.filter((key) => (holds[key] ?? 0) >= 0.005);
  if (!slices.length) return '';
  const bar = slices
    .map((key) => `<span class="mix__slice mix__slice--${key}" style="flex:${Math.round(holds[key] * 1000)}"><title>${HOLDING_NAMES[key]}</title></span>`)
    .join('');
  const keys = slices
    .map((key) => `<li><i class="mix__dot mix__slice--${key}"></i>${capitalise(HOLDING_NAMES[key])}<b>${pct(holds[key])}</b></li>`)
    .join('');
  return `<div class="mix">${bar}</div><ul class="mix__keys">${keys}</ul>`;
}

/* Two years of declared dividends per share: the shape of a schedule the statement is
   too short to show. */
function payChart(asset) {
  const { dividends } = asset.run;
  const months = monthRange(shiftMonth(asset.lastMonth, -23), asset.lastMonth);
  const peak = Math.max(...months.map((month) => dividends[month] ?? 0));
  const bars = months
    .map((month, i) => {
      const value = dividends[month] ?? 0;
      const height = value ? Math.max(2, Math.round((value / peak) * 34)) : 1;
      return `<rect class="${value ? '' : 'spark__quiet'}" x="${i * 8}" y="${35 - height}" width="6" height="${height}" rx="1"><title>${monthLabel(month)}: ${value ? `R$ ${plain(value)} por ação` : 'sem pagamento'}</title></rect>`;
    })
    .join('');
  return `<svg class="spark spark--tall" width="190" height="36" aria-hidden="true">${bars}</svg>`;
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
  return `<span class="mark ${STATE_CLASS[asset.state]}" title="Paga ${cadenceName(asset.cadence)}">${STATE_LABEL[asset.state]}${detail}</span>`;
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
      if (!m.paid) {
        /* A missed month is a hole in the series; a quiet one, on a schedule that does
           not pay monthly, is just not due. */
        const shape = m.skipped
          ? `class="spark__gap" y="0" height="16"`
          : `class="spark__quiet" y="14" height="2"`;
        return `<rect ${shape} x="${i * pitch}" width="${pitch - 2}" rx="1"><title>${monthLabel(m.month)}: ${m.skipped ? 'sem pagamento' : 'fora do calendário'}</title></rect>`;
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

/* One measurement per line: what it is, what it reads, and how that reads. */
const CHIPS = { good: 'bom', mid: 'atenção', bad: 'ruim' };
const signalRow = (item) => `
  <li class="signal">
    <span class="signal__label">${item.label}</span>
    <span class="signal__value">${item.value}</span>
    ${CHIPS[item.tone] ? `<span class="chip chip--${item.tone}">${CHIPS[item.tone]}</span>` : ''}
  </li>`;

const flagRow = (item) => `
  <li class="flag flag--${item.tone}">
    <span>${item.text}</span>
    ${item.cost ? `<b title="desconto aplicado à nota">−${item.cost}</b>` : ''}
    ${item.cap ? `<b title="teto imposto à nota">máx. ${item.cap}</b>` : ''}
  </li>`;

/* The weighted parts of the note, each bar filled by its score and labelled by its weight. */
function partBars(asset) {
  const rule = RATING[asset.class];
  const { parts } = asset.rating;
  if (!parts) return '';
  return Object.keys(PART_NAMES)
    .filter((key) => rule[key] > 0 && parts[key] != null)
    .map((key) => `
      <div class="part">
        <span class="part__name">${PART_NAMES[key]}</span>
        <span class="part__track">
          <i class="part__fill part__fill--${partTone(parts[key])}" style="width:${Math.round(parts[key] * 100)}%"></i>
        </span>
        <span class="part__weight" title="peso na nota">${pct(rule[key])}</span>
      </div>`)
    .join('');
}

const tile = ([label, value, note]) => `
  <div class="tile">
    <span class="tile__label">${label}</span>
    <b class="tile__value">${value}</b>
    ${note ? `<span class="tile__note">${note}</span>` : ''}
  </div>`;

/* What a fund holds, or how a company's dividend has actually been landing. */
function mixPane(asset) {
  if (asset.holds) {
    return `<h4>Carteira declarada</h4>${mixBar(asset.holds)}
      <p class="pane__note">Informe de ${monthLabel(asset.filedAt)} entregue à CVM${
      asset.building ? ` · ${pct(asset.building)} em obras e terrenos` : ''}${
      asset.overdue ? ` · ${pct(asset.overdue)} vencido` : ''}</p>`;
  }
  if (asset.run) {
    return `<h4>Dividendos declarados</h4>${payChart(asset)}
      <p class="pane__note">${asset.run.year ? `${money(asset.run.year)} por ação em 12 meses` : 'nada nos últimos 12 meses'} · paga ${cadenceName(asset.cadence)}${
      asset.run.growth != null ? ` · ${plainSigned(asset.run.growth * 100)} contra os 12 anteriores` : ''}</p>`;
  }
  return '';
}

function signalPane(asset) {
  const { facts, flags, notes } = asset.rating;
  const signals = facts.length
    ? facts.map(signalRow).join('')
    : notes.map((text) => `<li class="signal"><span class="signal__value">${text}</span></li>`).join('');
  return `
    <h4>Sinais</h4>
    <ul class="signals">${signals}</ul>
    ${flags.length ? `<ul class="flags">${flags.map(flagRow).join('')}</ul>` : ''}`;
}

function renderDetail(asset) {
  const { score, label, tone } = asset.rating;
  const how = asset.moves.length
    ? 'Posição inicial pela cotação anterior ao primeiro pagamento; cada compra pela cotação da janela em que as cotas mudaram'
    : `Cotação de ${monthLabel(shiftMonth(asset.firstMonth, -1))}: a posição não mudou no período, e compras anteriores ao extrato não constam nele`;

  const tiles = [
    ['Posição', asset.shares != null ? `${asset.shares} cotas` : '—',
      asset.position ? money(asset.position) : 'posição encerrada'],
    ['Cotação', asset.price != null ? money(asset.price) : '—',
      asset.priceChange != null ? `${plainSigned(asset.priceChange)} desde ${monthLabel(asset.firstMonth)}` : null],
    ['Preço médio', asset.cost ? money(asset.cost) : '—',
      asset.costChange != null
        ? `${plainSigned(asset.costChange)}${asset.costEstimated ? ' · estimado' : ''}`
        : (asset.costEstimated ? 'estimado' : null)],
    ['Ganho', asset.gain != null ? money(asset.gain) : '—',
      asset.gain != null ? `com proventos ${money(asset.gain + asset.total)}` : null],
    ['Recebido', money(asset.total), `${money(asset.average)} por mês, na média`],
    ['Yield', asset.runYield != null ? `${percent(asset.runYield)} ao ano` : '—',
      asset.yieldOnCost ? `${percent(asset.yieldOnCost)} sobre o custo` : null],
    ['Retorno da posição', asset.position ? `${Math.round(asset.position / asset.average)} meses` : '—',
      'de renda para pagar o que está investido'],
  ];

  const moves = asset.moves
    .map((m) => `<li>Posição <b>${m.sharesChange > 0 ? '+' : '−'}${Math.abs(m.sharesChange)} cotas</b> entre ${monthLabel(shiftMonth(m.month, -1))} e ${monthLabel(m.month)}</li>`)
    .join('');

  const rows = asset.history
    .slice()
    .reverse()
    .map((m) => `
      <tr${m.skipped ? ' class="miss"' : ''}>
        <td>${monthLabel(m.month)}</td>
        <td class="n">${m.paid ? money(m.value) : `<span class="void">${m.skipped ? 'não pagou' : 'fora do calendário'}</span>`}</td>
        <td class="n">${m.shares ?? '—'}</td>
        <td class="n">${m.perShare != null ? `R$ ${perShare(m.perShare)}` : dash}</td>
        <td class="n">${m.close != null ? money(m.close) : dash}</td>
        <td class="n">${m.yield != null ? percent(m.yield) : dash}</td>
        <td class="n">${m.paid ? points(m.dyChange) : dash}</td>
      </tr>`)
    .join('');

  const mix = mixPane(asset);
  return `
    <tr class="detail">
      <td colspan="99">
        <div class="detail__box">
          <div class="tiles">${tiles.map(tile).join('')}</div>
          ${moves ? `<ul class="moves">${moves}</ul>` : ''}
          <div class="panes">
            <section class="pane">
              <h4>Avaliação</h4>
              <p class="score">
                <b class="score__value grade--${tone}">${score ?? '—'}</b>
                <span class="score__label">${label}</span>
              </p>
              <div class="parts">${partBars(asset)}</div>
              <p class="pane__note">${[asset.segment, asset.name ? escapeHtml(asset.name) : null].filter(Boolean).join(' · ')}</p>
            </section>
            ${mix ? `<section class="pane">${mix}</section>` : ''}
            <section class="pane pane--wide">${signalPane(asset)}</section>
          </div>
          <div class="panes panes--split">
            <section class="pane">
              <h4>Mês a mês</h4>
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
            </section>
            <section class="pane">
              <h4>Ajustes</h4>
              <label class="tweak">
                Preço médio de compra
                <input class="cost" type="number" min="0" step="0.01" inputmode="decimal"
                  value="${costs[asset.ticker] ?? ''}" placeholder="${asset.costEstimate ? plain(asset.costEstimate) : '—'}"
                  data-cost="${asset.ticker}" aria-label="Preço médio de compra de ${asset.ticker}">
              </label>
              <p class="pane__note">${how}${asset.costPartial ? ' · parte das compras ficou sem cotação' : ''}</p>
              <label class="check">
                <input type="checkbox" data-sold="${asset.ticker}"${asset.sold ? ' checked' : ''}>
                Posição vendida
              </label>
            </section>
          </div>
        </div>
      </td>
    </tr>`;
}

/* -------------------------------------------------- the note, explained */

const KIND_NAMES = { fii: 'FII', acao: 'Ação', '': 'Ambos' };

function methodTable() {
  const rows = Object.keys(PART_NAMES)
    .map((key) => {
      const [fund, stock] = PART_ABOUT[key];
      const about = !fund ? `só em ação: ${stock}`
        : fund === stock ? fund
          : `${fund}<span class="method__alt">em ação: ${stock}</span>`;
      return `
        <tr>
          <th scope="row">${PART_NAMES[key]}</th>
          <td class="n">${RATING.fii[key] ? pct(RATING.fii[key]) : dash}</td>
          <td class="n">${RATING.acao[key] ? pct(RATING.acao[key]) : dash}</td>
          <td>${about}</td>
        </tr>`;
    })
    .join('');
  return `
    <table>
      <thead>
        <tr>
          <th scope="col">Medida</th>
          <th scope="col" class="n">FII</th>
          <th scope="col" class="n">Ação</th>
          <th scope="col">O que olha</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function riskTable(list) {
  const rows = list
    .map(([kind, name, trigger, effect]) => `
      <tr>
        <th scope="row">${name}</th>
        <td>${KIND_NAMES[kind]}</td>
        <td>${trigger}</td>
        <td class="n">${effect}</td>
      </tr>`)
    .join('');
  return `
    <table>
      <thead>
        <tr>
          <th scope="col">Sinal</th>
          <th scope="col">Classe</th>
          <th scope="col">Gatilho</th>
          <th scope="col" class="n">Nota</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function analysisCard(asset) {
  const { score, label, tone } = asset.rating;
  const mix = mixPane(asset);
  return `
    <article class="card">
      <header class="card__head">
        <span class="card__ticker">${asset.ticker}</span>
        ${asset.segment ? `<span class="tag">${asset.segment}</span>` : ''}
        <span class="grade grade--${tone}">${label}${score != null ? `<b>${score}</b>` : ''}</span>
      </header>
      ${asset.name ? `<p class="card__name">${escapeHtml(asset.name)}</p>` : ''}
      <div class="tiles tiles--tight">
        ${tile(['Recebido', money(asset.total), `${money(asset.average)} por mês`])}
        ${tile(['Yield', asset.runYield != null ? `${percent(asset.runYield)} ao ano` : '—',
          asset.yieldOnCost ? `${percent(asset.yieldOnCost)} sobre o custo` : null])}
        ${tile(['Posição', asset.position ? money(asset.position) : '—',
          asset.shares != null ? `${asset.shares} cotas` : null])}
        ${tile(['Ganho', asset.gain != null ? money(asset.gain) : '—',
          asset.gain != null ? `com proventos ${money(asset.gain + asset.total)}` : null])}
      </div>
      <div class="parts">${partBars(asset)}</div>
      ${mix ? `<div class="card__mix">${mix}</div>` : ''}
      ${signalPane(asset)}
    </article>`;
}

function renderAnalysis(assets) {
  $('#analysis').innerHTML = `
    <section class="method">
      <h2>Como a nota é calculada</h2>
      <p>
        Cada ativo recebe uma nota de 0 a 100 e um rótulo. A nota é a média ponderada das
        medidas abaixo; a medida sem dado por trás devolve o próprio peso às outras, em vez
        de valer zero. Renda e entrada pesam metade contra uma faixa fixa e metade contra o
        resto da carteira — a faixa sozinha achata tudo, e o ranking sozinho sempre coroa
        alguém, por fraco que esteja o conjunto. Depois da soma vêm os descontos e os tetos.
      </p>
      <div class="scroll">${methodTable()}</div>
      <h3>Descontos</h3>
      <p>Saem da nota depois da soma ponderada e podem se acumular.</p>
      <div class="scroll">${riskTable(PENALTIES())}</div>
      <h3>Tetos</h3>
      <p>Não descontam nada: enquanto o fato valer, a nota não passa daquele valor.</p>
      <div class="scroll">${riskTable(CEILINGS())}</div>
      <h3>Faixas</h3>
      <p>
        <b>Reforçar</b> de 70 para cima · <b>Manter</b> de 52 a 69 ·
        <b>Observar</b> de 35 a 51 · <b>Evitar</b> abaixo de 35.
      </p>
      <h3>De onde vêm os números</h3>
      <p>
        Quantidade de cotas, rendimento de cada mês e as datas saem do extrato, lido no
        próprio navegador. Cotação, fechamentos mensais e dividendos declarados vêm do proxy
        em <code>serve.py</code>. De um fundo, o patrimônio líquido, o valor patrimonial da
        cota, o número de cotistas, a carteira, a alavancagem e as obras vêm do informe
        mensal entregue à CVM. De uma empresa, o setor, o valor de mercado, o P/L, o P/VP,
        o payout, o retorno sobre o patrimônio, a margem e a dívida vêm dos dados da própria
        companhia. Nada aqui olha vacância, contrato, vencimento de dívida ou governança, e
        nada aqui é recomendação de compra ou venda.
      </p>
    </section>
    <h2 class="cards__title">Carteira hoje <span>${assets.length} ${assets.length === 1 ? 'ativo' : 'ativos'}</span></h2>
    <div class="cards">${assets.map(analysisCard).join('')}</div>`;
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
      <th scope="col" class="n">DY pago</th>
      <th scope="col" class="n" title="Diferença do DY para o pagamento anterior">DY vs. ant.</th>
      <th scope="col" class="n">DY médio</th>
      <th scope="col" class="n">Recebido</th>
      <th scope="col">Situação</th>
      <th scope="col">Avaliação</th>
    </tr>`;

  $('#rows').innerHTML = assets
    .map((a) => {
      const open = ui.expanded.has(a.ticker);
      /* On anything but a monthly payer these two read per payment, not per month. */
      const per = a.cadence > 1 ? ` title="por pagamento · paga ${cadenceName(a.cadence)}"` : '';
      const row = `
        <tr class="row${a.sold ? ' row--sold' : ''}" tabindex="0" role="button" aria-expanded="${open}" data-ticker="${a.ticker}">
          <td class="ticker">${a.ticker}</td>
          <td>${a.segment ? `<span title="${escapeHtml(a.name ?? '')}">${a.segment}</span>`
            : `<span class="void" title="${escapeHtml(a.name ?? 'sem classificação')}">—</span>`}</td>
          <td>${sparkline(a.history)}</td>
          <td class="n">${a.shares ?? dash}</td>
          <td class="n">${a.price != null ? money(a.price) : dash}</td>
          <td class="n">${signed(a.costChange)}</td>
          <td class="n"${per}>${a.yield != null ? percent(a.yield) : dash}</td>
          <td class="n">${points(a.dyChange)}</td>
          <td class="n"${per}>${a.avgYield != null ? percent(a.avgYield) : dash}</td>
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
    if (!entry.paid) return `<td class="n void" title="paga ${cadenceName(asset.cadence)}">·</td>`;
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

/*
 * The exchange prices everything in the currency that bought it; the rate of the pair that
 * bought that currency turns the ledger back into the one the money came in as, which is
 * the only footing on which it can be read against the amount put in.
 */
function renderCrypto() {
  const book = cryptoBook();
  $('#period').textContent = book.since ? `${dayLabel(book.since)} – ${dayLabel(book.until)}` : '';

  if (!book.positions.length) {
    $('#crypto').innerHTML = `
      <section class="pane">
        <h4>Cripto</h4>
        <p class="pane__note">Nenhuma ordem executada nos arquivos carregados${
          book.canceled ? ` · ${book.canceled} canceladas` : ''}.</p>
      </section>`;
    return;
  }

  const coin = (value) => `${plain(value)} ${book.money}`;
  const home = (value) => (book.rate != null ? money(value * book.rate) : coin(value));
  const homeSigned = (value) => (value == null ? dash
    : book.rate != null ? signedMoney(value * book.rate) : signedMoney(value, coin));

  const tiles = [];
  if (book.entered != null) {
    tiles.push(['Aportado', money(book.entered),
      `${amount(book.bought)} ${book.money} a ${money(book.paid)}`]);
  }
  tiles.push(
    ['Em aberto', home(book.value),
      `custo ${coin(book.cost)}${book.partial ? ' · falta cotação' : ''}`],
    ['Não realizado', homeSigned(book.unrealized),
      book.unrealized != null ? `${plainSigned(book.unrealized / book.cost * 100)} · ${book.holding} ${
        book.holding === 1 ? 'posição' : 'posições'}` : 'sem cotação'],
    ['Realizado', homeSigned(book.realized), `${coin(book.realized)} em vendas`],
  );
  if (book.exchange != null) {
    tiles.push(['Câmbio', signedMoney(book.exchange),
      `${book.money} a ${money(book.rate)} hoje · custo ${money(book.paid)}`]);
  }
  const outcome = book.rate != null && book.exchange != null
    ? book.result * book.rate + book.exchange : null;
  tiles.push(['Resultado', outcome != null ? signedMoney(outcome) : homeSigned(book.result),
    outcome != null && book.entered
      ? `${plainSigned(outcome / book.entered * 100)} sobre o aportado`
      : 'moeda e cripto somadas']);

  $('#crypto').innerHTML = `<div class="tiles">${tiles.map(tile).join('')}</div>${
    ui.view === 'orders' ? orderSheet(book) : positionSheet(book)}`;
}

/* What the orders add up to, position by position, priced in the currency that bought
   them: the tiles above already carry the conversion. */
function positionSheet(book) {
  const rows = book.positions.map((position) => `
    <tr>
      <td class="ticker">${position.asset}</td>
      <td>${position.qty > 0
        ? '<span class="mark mark--ok">aberta</span>'
        : '<span class="mark mark--sold">encerrada</span>'}</td>
      <td class="n">${position.qty > 0 ? amount(position.qty) : dash}</td>
      <td class="n">${position.unit != null ? quoted(position.unit) : dash}</td>
      <td class="n">${position.price != null ? quoted(position.price) : dash}</td>
      <td class="n">${position.qty > 0 ? plain(position.cost) : dash}</td>
      <td class="n">${position.value != null ? plain(position.value) : dash}</td>
      <td class="n">${position.unrealized != null ? signedMoney(position.unrealized, plain) : dash}</td>
      <td class="n">${position.realized ? signedMoney(position.realized, plain) : dash}</td>
      <td class="n">${signedMoney(position.result, plain)}</td>
      <td class="n">${position.trades}</td>
      <td>${dayLabel(position.until)}</td>
    </tr>`).join('');

  const recent = book.recent.map((order) => orderRow(order)).join('');

  return `
    <h2 class="cards__title">
      Posições
      <span>${book.trades} ordens executadas · valores em ${book.money}</span>
    </h2>
    <div class="sheet">
      <table>
        <thead>
          <tr>
            <th scope="col">Ativo</th>
            <th scope="col">Situação</th>
            <th scope="col" class="n">Quantidade</th>
            <th scope="col" class="n">Preço médio</th>
            <th scope="col" class="n">Preço hoje</th>
            <th scope="col" class="n">Custo</th>
            <th scope="col" class="n">Valor</th>
            <th scope="col" class="n">Não realizado</th>
            <th scope="col" class="n">Realizado</th>
            <th scope="col" class="n">Resultado</th>
            <th scope="col" class="n">Ordens</th>
            <th scope="col">Última</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td>${book.holding} ${book.holding === 1 ? 'aberta' : 'abertas'}</td>
            <td></td>
            <td></td>
            <td></td>
            <td class="n">${plain(book.cost)}</td>
            <td class="n">${plain(book.value)}</td>
            <td class="n">${signedMoney(book.unrealized, plain)}</td>
            <td class="n">${signedMoney(book.realized, plain)}</td>
            <td class="n">${signedMoney(book.result, plain)}</td>
            <td class="n">${book.trades}</td>
            <td></td>
          </tr>
        </tfoot>
      </table>
    </div>
    <div class="panes">
      <section class="pane pane--wide">
        <h4>Últimas ordens</h4>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Data</th>
                <th scope="col">Par</th>
                <th scope="col">Lado</th>
                <th scope="col" class="n">Quantidade</th>
                <th scope="col" class="n">Preço</th>
                <th scope="col" class="n">Total</th>
              </tr>
            </thead>
            <tbody>${recent}</tbody>
          </table>
        </div>
      </section>
      <section class="pane">
        <h4>O que o relatório não traz</h4>
        <ul class="notes">
          <li>${book.canceled} ordens canceladas ficam de fora: só o que executou entra na conta.</li>
          <li>As taxas de cada ordem não vêm no relatório, então o custo real é um pouco maior
            e o resultado um pouco menor do que o mostrado.</li>
          <li>Depósitos, saques, conversões e recompensas não estão aqui: o saldo em
            ${book.money} não sai deste extrato, apenas o que foi comprado e vendido.</li>
          <li>Preço de agora e a cotação da moeda vêm da própria corretora, par por par,
            pelo proxy em <code>serve.py</code>.</li>
        </ul>
      </section>
    </div>`;
}

/* A canceled order filled nothing, so it has no price and no total to state. It is listed
   anyway, on the orders screen: what was tried and undone is part of the history. */
const ORDER_STATES = { FILLED: 'executada', CANCELED: 'cancelada', EXPIRED: 'expirada' };
const orderState = (status) =>
  ORDER_STATES[status] ?? status.toLowerCase().replace(/_/g, ' ');

const orderRow = (order, full) => `
  <tr>
    <td>${dayLabel(order.at.slice(0, 10))}</td>
    <td class="ticker">${order.pair}</td>
    <td><span class="delta delta--${order.side === 'BUY' ? 'up' : 'down'}">${
      order.side === 'BUY' ? 'compra' : 'venda'}</span></td>
    ${full ? `<td><span class="mark mark--${order.status === 'FILLED' ? 'ok' : 'sold'}">${
      orderState(order.status)}</span></td>` : ''}
    <td class="n">${order.qty > 0 ? amount(order.qty) : dash}</td>
    <td class="n">${order.price > 0 ? quoted(order.price) : dash}</td>
    <td class="n">${order.total > 0 ? plain(order.total) : dash}</td>
    ${full ? `<td>${order.money}</td>` : ''}
  </tr>`;

/* The export as it stands: every order, executed or not, newest first. */
function orderSheet(book) {
  const rows = orders
    .slice()
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((order) => orderRow(order, true))
    .join('');

  return `
    <h2 class="cards__title">
      Ordens
      <span>${orders.length} no relatório · ${book.trades} executadas · ${
        book.canceled} canceladas</span>
    </h2>
    <div class="sheet">
      <table>
        <thead>
          <tr>
            <th scope="col">Data</th>
            <th scope="col">Par</th>
            <th scope="col">Lado</th>
            <th scope="col">Situação</th>
            <th scope="col" class="n">Quantidade</th>
            <th scope="col" class="n">Preço</th>
            <th scope="col" class="n">Total</th>
            <th scope="col">Moeda</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function render() {
  /* Each screen has its own documents: statements here, executed orders there. */
  const loaded = PAGE === 'crypto' ? orders.length > 0 : entries.length > 0;
  $('#blank').hidden = loaded;
  $('#report').hidden = !loaded;
  $('#sources').textContent = `Arquivos (${sources.length})`;
  $('#sourceList').innerHTML = sources
    .map((s) => `<li>${escapeHtml(s.name)} · ${s.count} linhas</li>`)
    .join('');
  if (!loaded) { $('#period').textContent = ''; return; }

  [...$('#views').children]
    .forEach((button) => button.classList.toggle('is-on', button.dataset.view === ui.view));
  if (PAGE === 'crypto') { renderCrypto(); return; }

  const explained = ui.view === 'analysis';
  $('#sheet').hidden = explained;
  $('#analysis').hidden = !explained;

  const { assets, months, current } = summarise();
  $('#period').textContent = `${monthLabel(months[0])} – ${monthLabel(current)}`;

  const visible = assets
    .filter((a) => ui.kind === 'all' || a.class === ui.kind)
    .filter((a) => a.ticker.includes(ui.query.toUpperCase()))
    .sort((a, b) => (a.sold ? 1 : 0) - (b.sold ? 1 : 0) || SORTERS[ui.sort](a, b));

  renderSummary(visible, months, current);
  $('#foot').innerHTML = '';
  if (explained) renderAnalysis(visible.filter((a) => !a.sold));
  else if (ui.view === 'month') renderMonths(visible, months);
  else renderAssets(visible);
}

/* -------------------------------------------------- events */

/* One file, two pages: a control the current one does not carry simply has no listener. */
const on = (selector, event, handler) => $(selector)?.addEventListener(event, handler);

function toggle(ticker) {
  if (ui.expanded.has(ticker)) ui.expanded.delete(ticker);
  else ui.expanded.add(ticker);
  render();
}

on('#file', 'change', (event) => {
  ingestFiles([...event.target.files]);
  event.target.value = '';
});

on('#refresh', 'click', () => priceAll(true));

on('#reset', 'click', () => {
  if (!confirm('Apagar os lançamentos salvos neste navegador?')) return;
  entries = [];
  trades = [];
  orders = [];
  sources = [];
  write(STORE.entries, entries);
  write(STORE.trades, trades);
  write(STORE.orders, orders);
  write(STORE.sources, sources);
  render();
});

on('#rows', 'click', (event) => {
  if (event.target.matches('input')) return;
  const row = event.target.closest('.row');
  if (row) toggle(row.dataset.ticker);
});

on('#rows', 'keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('.row');
  if (!row || event.target.matches('input')) return;
  event.preventDefault();
  toggle(row.dataset.ticker);
});

on('#rows', 'change', (event) => {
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

on('#views', 'click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.view = button.dataset.view;
  render();
});

on('#kinds', 'click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.kind = button.dataset.kind;
  [...event.currentTarget.children].forEach((b) => b.classList.toggle('is-on', b === button));
  render();
});

on('#query', 'input', (event) => { ui.query = event.target.value.trim(); render(); });
on('#sort', 'change', (event) => { ui.sort = event.target.value; render(); });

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

/* Only what the current screen shows is fetched: the crypto ledger has no use for a
   fund filing, and the statements have none for a spot price. */
function priceAll(force) {
  return PAGE === 'crypto'
    ? loadCoins(force)
    : Promise.all([loadQuotes(force), loadFunds(), loadStocks()]);
}

render();
priceAll();
if (PAGE !== 'crypto') Promise.all([loadSold(), loadTypes()]).then(render);
ingestFolder().then(() => priceAll());
