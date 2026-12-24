/*
 * Reads brokerage statements and exchange order exports (PDF) in the browser: income per
 * ticker on one screen, the crypto ledger on the other. Documents are parsed locally with
 * pdf.js; prices come from the proxy in serve.py. Nothing but the ticker list ever leaves
 * the machine.
 *
 * Both screens run this same file and share what was parsed, so a document dropped on
 * either one lands where its content belongs. The page says which screen it is.
 */
/* The options screen reads no document, so the page does not load the PDF library. */
if (typeof pdfjsLib !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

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
  options: 'proventos.options',
  ivRank: 'proventos.ivrank',
  watch: 'proventos.watch',
  optionTrades: 'proventos.optionTrades',
  optionAlerts: 'proventos.optionAlerts',
};
const QUOTE_TTL = 30 * 60 * 1000;
const FUND_TTL = 7 * 24 * 60 * 60 * 1000;  /* the CVM filings are monthly */
const STOCK_TTL = 24 * 60 * 60 * 1000;  /* a balance sheet closes once a quarter */
const SPOT_TTL = 30 * 60 * 1000;
const OPTION_TTL = 60 * 60 * 1000;  /* B3 publishes one option file per session */
const IV_RANK_TTL = 12 * 60 * 60 * 1000;  /* a year of sessions gains one a day */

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
/* Which shares the options screen follows, and the put series B3 last listed for them. */
const WATCHED = ['ITSA4', 'PETR4', 'ITUB4', 'CMIG4'];
let watch = read(STORE.watch, WATCHED);
/* Options sold or bought, as recorded by hand: the broker has no export this reads. */
let optionTrades = read(STORE.optionTrades, []);
/* When to be told a position has paid, and what the watcher on the server answered last. */
/* Mirrors the watcher's own defaults: half the premium earned, and the delta at which a
   sold put stops being a rental and starts being a bet on the share. */
const ALERT_DEFAULTS = { on: false, trigger: 0.5, ceiling: 0.45 };
let alerts = read(STORE.optionAlerts, { ...ALERT_DEFAULTS });
let alertState = null;
/* Share prices of the minute. Nothing here outlives the tab: it is a price, not a record. */
let spots = { at: 0, data: {} };
/* The option's own price, when a MetaTrader 5 terminal is feeding mt5feed.py. */
let seriesQuotes = { at: 0, data: {}, feed: null };
let chains = cached(STORE.options);
/* Where today's implied volatility sits inside its own year, share by share. */
let ivRank = cached(STORE.ivRank);
const PAGE = document.body.dataset.page;
const ui = {
  view: PAGE === 'crypto' ? 'positions' : 'asset',
  kind: 'fii', query: '', sort: 'rating', expanded: new Set(),
  /* the options screen: which share, which expiration, and how far out of the money */
  under: watch[0], expiry: '', band: 'all', liquid: true, optSort: 'annual',
  optView: 'board',
  /* the deal being simulated; a premium of null means the board's own is still standing */
  calc: { series: '', side: 'sell', qty: 100, premium: null, fees: 0 },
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

async function loadQuotes(force, list) {
  const tickers = list ?? [...new Set(entries.map((e) => e.ticker))];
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

/* A share files no monthly report; the quote API is where the company behind it is.
   The options screen asks for its own underlyings, which are shares nobody may hold. */
async function loadStocks(only) {
  const held = new Set(entries.map((e) => e.ticker));
  const tickers = only ?? [...held].filter((ticker) => classOf(ticker, held) === 'acao');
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

/*
 * Strike and expiration are not in any quote API for this market: they are in the file
 * B3 publishes after each session, and the proxy reads it. One request covers every
 * followed share, because one file answers for all of them.
 */
async function loadOptions(force) {
  const wanted = chainTickers();
  if (!wanted.length) return;

  const stale = Date.now() - chains.at > OPTION_TTL;
  const missing = wanted.filter((ticker) => !chains.data[ticker]);
  if (!force && !stale && !missing.length) return;

  say('Buscando opções…');
  try {
    const response = await fetch(`api/options?tickers=${wanted.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    chains = keep(STORE.options, { ...chains.data, ...(await response.json()) });
    render();
    say('Opções atualizadas', 4000);
  } catch {
    say('Opções indisponíveis — inicie com python serve.py', 8000);
  }
}

/*
 * A premium is only expensive against what the same share usually charges, so the rank
 * comes from a year of its own closes — the whole yearly file the exchange publishes,
 * read once on the server and kept for half a day. The board works without it: a missing
 * rank drops the card, it never blocks the chain.
 */
async function loadIvRank(force) {
  const wanted = chainTickers();
  if (!wanted.length) return;

  const stale = Date.now() - ivRank.at > IV_RANK_TTL;
  const missing = wanted.filter((ticker) => !ivRank.data[ticker]);
  if (!force && !stale && !missing.length) return;

  try {
    const response = await fetch(`api/ivrank?tickers=${wanted.join(',')}`);
    if (!response.ok) throw new Error(String(response.status));
    ivRank = keep(STORE.ivRank, { ...ivRank.data, ...(await response.json()) });
    render();
  } catch { /* the board prices without it, minus whether the price is dear */ }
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

/* -------------------------------------------------- options */

/*
 * Sessions B3 does not hold. Everything an option is worth counts business days, not
 * calendar ones — the days until expiry, the annualised return, the time in the model —
 * and a holiday is not one of them.
 */
const B3_CLOSED = new Set([
  '2026-01-01', '2026-02-16', '2026-02-17', '2026-04-03', '2026-04-21', '2026-05-01',
  '2026-06-04', '2026-09-07', '2026-10-12', '2026-11-02', '2026-11-20', '2026-12-24',
  '2026-12-25', '2026-12-31',
  '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-26', '2027-04-21', '2027-05-01',
  '2027-05-27', '2027-09-07', '2027-10-12', '2027-11-02', '2027-11-15', '2027-11-20',
  '2027-12-24', '2027-12-25', '2027-12-31',
  '2028-01-01', '2028-02-28', '2028-02-29', '2028-04-14', '2028-04-21', '2028-05-01',
  '2028-06-15', '2028-09-07', '2028-10-12', '2028-11-02', '2028-11-15', '2028-11-20',
  '2028-12-25', '2028-12-29',
]);
const YEAR = 252;

const today = () => new Date().toISOString().slice(0, 10);

/* From one date, not counting it, to another, counting it: the way B3 quotes the term. */
function workdays(from, to) {
  if (!from || !to || to <= from) return 0;
  const cursor = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  let days = 0;
  while (cursor < end) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !B3_CLOSED.has(cursor.toISOString().slice(0, 10))) {
      days++;
    }
  }
  return days;
}

/* Cumulative normal, Zelen & Severo 26.2.17: seven digits, more than a delta needs. */
function normalCdf(x) {
  if (x < 0) return 1 - normalCdf(-x);
  const t = 1 / (1 + 0.2316419 * x);
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937
    + t * (-1.821255978 + t * 1.330274429))));
  return 1 - (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) * poly;
}

const d1of = (spot, strike, rate, vol, time) =>
  (Math.log(spot / strike) + (rate + (vol * vol) / 2) * time) / (vol * Math.sqrt(time));

/*
 * A European put under Black-Scholes. The series B3 lists on shares are American and
 * worth a shade more, and a dividend inside the window moves both sides — but B3 adjusts
 * these strikes for dividends, and over the weeks a sold put lives that gap shifts the
 * delta far less than the choice of strike does.
 */
function putPrice(spot, strike, rate, vol, time) {
  if (!(time > 0) || !(vol > 0)) return Math.max(strike - spot, 0);
  const d1 = d1of(spot, strike, rate, vol, time);
  const d2 = d1 - vol * Math.sqrt(time);
  return strike * Math.exp(-rate * time) * normalCdf(-d2) - spot * normalCdf(-d1);
}

/* The volatility at which the model agrees with what the series actually traded for.
   Bisection: the price only ever rises with volatility, and nothing else need be true. */
function impliedVol(price, spot, strike, rate, time) {
  if (!(price > 0) || !(time > 0) || !(spot > 0)) return null;
  /* Under the discounted intrinsic value, or over the strike, no volatility fits. */
  if (price <= Math.max(strike * Math.exp(-rate * time) - spot, 0) + 1e-6) return null;
  if (price >= strike) return null;
  let low = 0.01;
  let high = 4;
  if (putPrice(spot, strike, rate, high, time) < price) return null;
  for (let step = 0; step < 60; step++) {
    const mid = (low + high) / 2;
    if (putPrice(spot, strike, rate, mid, time) < price) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/* Negative, as a put's delta is: what the option gains for each real the share loses, and
   the closest thing on this screen to the chance of ending up exercised. */
function putDelta(spot, strike, rate, vol, time) {
  if (!(time > 0) || !(vol > 0)) return spot < strike ? -1 : 0;
  return normalCdf(d1of(spot, strike, rate, vol, time)) - 1;
}

/*
 * One share's put series, priced. The premium is read at the session close and so is the
 * volatility behind it; the delta is then taken again at today's price and today's
 * remaining days, which is the number that says whether a strike is still far enough.
 */
function optionBook(ticker) {
  const chain = chains.data[ticker];
  if (!chain || chain.error) return null;

  const { session, close } = chain;
  /* No rate answered is a rate of zero, not a rate of null halfway through a logarithm. */
  const rate = chain.rate ?? 0;
  const live = spots.data[ticker]?.price ?? quotes.data[ticker]?.price ?? close;
  const now = today();

  const series = (chain.puts ?? []).map((put) => {
    /* Both sides quoted is a price that could be hit; a single trade hours ago is a price
       that was, and on a parked series it can be days old. */
    const quoted = put.bid > 0 && put.ask > 0;
    const premium = quoted ? (put.bid + put.ask) / 2 : (put.last > 0 ? put.last : null);
    const filed = workdays(session, put.expiry);
    const vol = close && premium
      ? impliedVol(premium, close, put.strike, rate, filed / YEAR) : null;
    return { ...put, quoted, premium, vol, days: workdays(now, put.expiry) };
  });

  /* A series that formed no price still has a strike and a date, and how the market reads
     the rest of that expiry is the best stand-in for the volatility it is missing. */
  const byExpiry = {};
  series.forEach((one) => { if (one.vol) (byExpiry[one.expiry] ??= []).push(one.vol); });
  const across = series.map((one) => one.vol).filter(Boolean);

  series.forEach((one) => {
    one.assumed = !one.vol;
    one.vol = one.vol
      ?? (byExpiry[one.expiry]?.length ? median(byExpiry[one.expiry]) : null)
      ?? (across.length ? median(across) : null);
    one.delta = live && one.vol
      ? putDelta(live, one.strike, rate, one.vol, one.days / YEAR) : null;
    one.distance = live ? one.strike / live - 1 : null;
    /* What the sale pays against the cash the strike ties up, and that rate over a year. */
    one.return = one.premium ? one.premium / one.strike : null;
    one.annual = one.return && one.days > 0 ? (1 + one.return) ** (YEAR / one.days) - 1 : null;
    one.entry = one.premium ? one.strike - one.premium : null;
  });

  const expiries = [...new Set(series.map((one) => one.expiry))].sort();
  return { ticker, session, close, live, rate, series, expiries };
}

const DELTA_BANDS = {
  safe: (delta) => delta != null && Math.abs(delta) <= 0.15,
  mid: (delta) => delta != null && Math.abs(delta) > 0.15 && Math.abs(delta) <= 0.3,
  deep: (delta) => delta != null && Math.abs(delta) > 0.3,
  all: () => true,
};

const OPTION_SORTERS = {
  annual: (a, b) => (b.annual ?? -1) - (a.annual ?? -1),
  delta: (a, b) => Math.abs(a.delta ?? 9) - Math.abs(b.delta ?? 9),
  premium: (a, b) => (b.premium ?? -1) - (a.premium ?? -1),
  strike: (a, b) => b.strike - a.strike,
  expiry: (a, b) => a.expiry.localeCompare(b.expiry) || b.strike - a.strike,
  liquidity: (a, b) => b.trades - a.trades || b.contracts - a.contracts,
};

/* -------------------------------------------------- formatting */

const MONTH_NAMES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const money = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const plain = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const perShare = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const whole = (v) => v.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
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

/* -------------------------------------------------- charts */

/*
 * Every figure on the site is drawn here, on canvas, so a chart is one code path and one
 * set of bugs rather than three. The box owns the width and the markup owns the height,
 * and the backing store is that size times the device ratio — but the height attribute is
 * the backing store, so reading it back on the next draw would feed the product in as the
 * new intent and grow the canvas a little on every repaint. The intended height is read
 * once and kept on the node instead of recovered from the field we overwrite.
 */
const CHART = {
  grid: 'rgba(255, 255, 255, 0.05)',
  axis: '#5d6a80',
  rule: 'rgba(255, 255, 255, 0.3)',
  accent: '#5b7cfa',
  good: '#19d69b',
  mid: '#f7b955',
  bad: '#ff5f70',
  flat: '#67748c',
};
const CHART_INK = {
  accent: CHART.accent, good: CHART.good, mid: CHART.mid, bad: CHART.bad, flat: CHART.flat,
};

/* An axis label is read at a glance, so it rounds: cents below a hundred, nothing above. */
const axisNumber = (v) => (Math.abs(v) >= 1000
  ? `${(v / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`
  : v.toLocaleString('pt-BR', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 }));

/*
 * An axis is only readable when its ticks are numbers a person would have chosen: the ends
 * are pushed out to the nearest round step, never pulled in, so no point falls off the grid.
 */
function niceSpan(min, max, steps = 4) {
  if (!(max > min)) return { min, max };
  const base = 10 ** Math.floor(Math.log10((max - min) / steps));
  for (const scale of [base, base * 10, base * 100]) {
    for (const mult of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) {
      const step = mult * scale;
      const low = Math.floor(min / step) * step;
      if (low + step * steps >= max - 1e-9) return { min: low, max: low + step * steps };
    }
  }
  return { min, max };
}

function chartSurface(canvas, pad) {
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(canvas.clientWidth);
  const height = canvas.__h ?? (canvas.__h = Number(canvas.getAttribute('height')) || 200);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.height = `${height}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = '11px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  return {
    ctx, width, height, left: pad.left, top: pad.top,
    w: width - pad.left - pad.right, h: height - pad.top - pad.bottom,
  };
}

function roundRect(ctx, x, y, w, h, radius) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* Four lines and a number each: enough to read a level off, few enough to stay quiet. */
function chartGrid(box, min, max) {
  const { ctx } = box;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const y = Math.round(box.top + (box.h / 4) * i) + 0.5;
    ctx.strokeStyle = CHART.grid;
    ctx.beginPath();
    ctx.moveTo(box.left, y);
    ctx.lineTo(box.left + box.w, y);
    ctx.stroke();
    ctx.fillStyle = CHART.axis;
    ctx.textAlign = 'left';
    ctx.fillText(axisNumber(max - ((max - min) / 4) * i), box.left + box.w + 8, y);
  }
}

/* One hover for every chart: the chart says what sits under an x, this places the bubble. */
function chartHover(canvas, tip, hit) {
  if (!tip) return;
  canvas.onmousemove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const found = hit(event.clientX - rect.left);
    if (!found) { tip.hidden = true; return; }
    tip.hidden = false;
    tip.innerHTML = found.html;
    tip.style.left = `${Math.min(Math.max(found.x, 78), rect.width - 78)}px`;
    tip.style.top = `${Math.max(found.y, 38)}px`;
  };
  canvas.onmouseleave = () => { tip.hidden = true; };
}

/*
 * A chart is redrawn when the window changes width, and only then. Each one is kept under
 * a key so a repaint replaces its job instead of stacking a second copy of it, and a job
 * whose canvas has since been replaced or hidden finds nothing and returns.
 */
const chartJobs = new Map();
function chartJob(key, draw) {
  chartJobs.set(key, draw);
  draw();
}
let chartResizing;
window.addEventListener('resize', () => {
  clearTimeout(chartResizing);
  chartResizing = setTimeout(() => chartJobs.forEach((draw) => draw()), 160);
});

/* A bar each, the average behind them, and a label only where one still fits. */
function drawBars(canvas, rows, { tip = null, mean = null, format = money } = {}) {
  if (!canvas || !canvas.clientWidth || rows.length === 0) return;
  const box = chartSurface(canvas, { top: 16, right: 64, bottom: 24, left: 8 });
  const { ctx } = box;
  const peak = Math.max(...rows.map((row) => row.value), mean ?? 0);
  const { max } = niceSpan(0, peak > 0 ? peak : 1);
  chartGrid(box, 0, max);

  const pitch = box.w / rows.length;
  const width = Math.max(3, Math.min(30, pitch - 7));
  const yAt = (value) => box.top + box.h - (value / max) * box.h;
  const xAt = (i) => box.left + pitch * i + (pitch - width) / 2;

  rows.forEach((row, i) => {
    if (!(row.value > 0)) return;
    const y = yAt(row.value);
    const height = Math.max(2, box.top + box.h - y);
    const ink = CHART_INK[row.tone] ?? CHART.accent;
    const paint = ctx.createLinearGradient(0, y, 0, box.top + box.h);
    paint.addColorStop(0, ink);
    paint.addColorStop(1, `${ink}2e`);
    ctx.fillStyle = paint;
    roundRect(ctx, xAt(i), y, width, height, 4);
    ctx.fill();
  });

  if (mean > 0) {
    const y = Math.round(yAt(mean)) + 0.5;
    ctx.strokeStyle = CHART.rule;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(box.left, y);
    ctx.lineTo(box.left + box.w, y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /* Counted back from the last bar, so the newest month is always the one that is named. */
  const step = Math.max(1, Math.ceil((rows.length * 44) / box.w));
  ctx.fillStyle = CHART.axis;
  ctx.textAlign = 'center';
  for (let i = rows.length - 1; i >= 0; i -= step) {
    ctx.fillText(rows[i].label, xAt(i) + width / 2, box.height - 9);
  }

  chartHover(canvas, tip, (x) => {
    const i = Math.floor((x - box.left) / pitch);
    if (i < 0 || i >= rows.length) return null;
    return {
      x: box.left + pitch * i + pitch / 2,
      y: yAt(rows[i].value),
      html: `<b>${format(rows[i].value)}</b><span>${rows[i].note ?? rows[i].label}</span>`,
    };
  });
}

/*
 * A curve over a numeric axis: the result against the share's price at expiry, the
 * annualised return against the strike. Rules are the prices that mean something — the
 * strike, the break-even, the share as it trades now — and they go down behind the line.
 */
function drawCurve(canvas, points, {
  tip = null, rules = [], zero = false, dots = false, signFill = false,
  formatX = plain, ink = CHART.accent,
} = {}) {
  if (!canvas || !canvas.clientWidth || points.length < 2) return;
  const box = chartSurface(canvas, { top: 32, right: 64, bottom: 24, left: 8 });
  const { ctx } = box;

  const lowX = Math.min(...points.map((p) => p.x));
  const highX = Math.max(...points.map((p) => p.x));
  const values = points.map((p) => p.y).concat(zero ? [0] : []);
  let min = Math.min(...values);
  let max = Math.max(...values);
  const span = max - min || Math.abs(max) * 0.04 || 1;
  /* Breathing room above and below the data, but never across zero: an axis that runs to
     −50% when nothing on it is negative spends a quarter of the plot saying nothing. */
  const floor_ = min >= 0 ? 0 : -Infinity;
  const ceiling = max <= 0 ? 0 : Infinity;
  min = Math.max(min - span * 0.12, floor_);
  max = Math.min(max + span * 0.12, ceiling);
  ({ min, max } = niceSpan(min, max));

  const xAt = (v) => box.left + (highX === lowX ? box.w / 2 : ((v - lowX) / (highX - lowX)) * box.w);
  const yAt = (v) => box.top + box.h - ((v - min) / (max - min)) * box.h;
  chartGrid(box, min, max);

  /* Two label rows, taken in turn, so two rules close together do not print over each other. */
  rules.forEach((rule, i) => {
    if (rule.x < lowX || rule.x > highX) return;
    const x = Math.round(xAt(rule.x)) + 0.5;
    const tint = CHART_INK[rule.tone] ?? CHART.flat;
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = tint;
    ctx.setLineDash([3, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, box.top);
    ctx.lineTo(x, box.top + box.h);
    ctx.stroke();
    ctx.restore();
    const leftward = x > box.left + box.w - 92;
    ctx.fillStyle = tint;
    ctx.textAlign = leftward ? 'right' : 'left';
    ctx.fillText(rule.label, x + (leftward ? -5 : 5), 10 + (i % 2) * 13);
  });

  const trace = () => {
    ctx.beginPath();
    points.forEach((point, i) => {
      const x = xAt(point.x);
      const y = yAt(point.y);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
  };

  const zeroY = Math.max(box.top, Math.min(box.top + box.h, yAt(0)));
  if (signFill) {
    /* Green is what the curve earns and red is what it costs, split on the zero line. */
    ctx.save();
    trace();
    ctx.lineTo(xAt(highX), zeroY);
    ctx.lineTo(xAt(lowX), zeroY);
    ctx.closePath();
    ctx.clip();
    ctx.fillStyle = 'rgba(25, 214, 155, 0.2)';
    ctx.fillRect(box.left, box.top, box.w, zeroY - box.top);
    ctx.fillStyle = 'rgba(255, 95, 112, 0.2)';
    ctx.fillRect(box.left, zeroY, box.w, box.top + box.h - zeroY);
    ctx.restore();
  } else {
    ctx.save();
    trace();
    ctx.lineTo(xAt(highX), box.top + box.h);
    ctx.lineTo(xAt(lowX), box.top + box.h);
    ctx.closePath();
    const paint = ctx.createLinearGradient(0, box.top, 0, box.top + box.h);
    paint.addColorStop(0, 'rgba(91, 124, 250, 0.3)');
    paint.addColorStop(1, 'rgba(91, 124, 250, 0)');
    ctx.fillStyle = paint;
    ctx.fill();
    ctx.restore();
  }

  if (zero && min < 0 && max > 0) {
    const y = Math.round(yAt(0)) + 0.5;
    ctx.strokeStyle = CHART.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(box.left, y);
    ctx.lineTo(box.left + box.w, y);
    ctx.stroke();
  }

  ctx.strokeStyle = ink;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  trace();
  ctx.stroke();

  if (dots) {
    points.forEach((point) => {
      ctx.fillStyle = CHART_INK[point.tone] ?? ink;
      ctx.beginPath();
      ctx.arc(xAt(point.x), yAt(point.y), 3, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  ctx.fillStyle = CHART.axis;
  ctx.textAlign = 'left';
  ctx.fillText(formatX(lowX), box.left, box.height - 9);
  ctx.textAlign = 'right';
  ctx.fillText(formatX(highX), box.left + box.w, box.height - 9);

  chartHover(canvas, tip, (x) => {
    let near = null;
    points.forEach((point) => {
      const gap = Math.abs(xAt(point.x) - x);
      if (!near || gap < near.gap) near = { gap, point };
    });
    if (!near || !near.point.html) return null;
    return { x: xAt(near.point.x), y: yAt(near.point.y), html: near.point.html };
  });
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
  const sum = (month) => assets.reduce((t, a) => t + (a.history.find((m) => m.month === month)?.value ?? 0), 0);

  const total = assets.reduce((t, a) => t + a.total, 0);
  const inMonth = sum(current);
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
    /* The month's figure and the yield it produced are one fact, not two: the card reads
       as a rate over a sum, which is what a yield is. */
    ['Yield do mês', position ? percent((inMonth / position) * 100) : dash,
      `${money(inMonth)} em ${monthLabel(current)}`],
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

/* -------- the shape of the period, before the table says it line by line */

/*
 * The months as they were actually paid: one bar each, the period's average behind them,
 * and the month still running in its own colour, because it is the only one that can
 * still change. The bars follow the filter above them, so they answer for what is on
 * screen and not for a portfolio the screen is not showing.
 */
function paintIncomeChart(assets, months) {
  if (!$('#incomeChart')) return;
  const rows = months.map((month, i) => {
    const entries = assets.map((a) => a.history.find((h) => h.month === month)).filter(Boolean);
    const paying = entries.filter((h) => h.paid).length;
    const skipped = entries.filter((h) => h.skipped).length;
    return {
      label: monthLabel(month),
      value: entries.reduce((total, h) => total + h.value, 0),
      tone: i === months.length - 1 ? 'good' : 'accent',
      note: `${monthLabel(month)} · ${paying} de ${entries.length} pagaram${
        skipped ? ` · ${skipped} sem pagamento` : ''}`,
    };
  });
  const mean = rows.reduce((total, row) => total + row.value, 0) / (rows.length || 1);
  chartJob('income', () => drawBars($('#incomeChart'), rows, { tip: $('#incomeTip'), mean }));
  paintIncomeMix(assets);
}

/* Who is actually paying: six names and whatever is left over, as a share of the period. */
function paintIncomeMix(assets) {
  const box = $('#incomeMix');
  if (!box) return;
  const total = assets.reduce((sum, a) => sum + a.total, 0);
  if (!total) {
    box.innerHTML = '<p class="pane__note">Nenhum provento no filtro atual.</p>';
    return;
  }
  const top = assets.slice().sort((a, b) => b.total - a.total).slice(0, 6);
  const rest = total - top.reduce((sum, a) => sum + a.total, 0);
  const rows = top.map((a) => [a.ticker, a.total]);
  if (rest > 0.005) rows.push(['outros', rest]);

  box.innerHTML = `
    <div class="parts">${rows.map(([name, value]) => `
      <div class="part" title="${money(value)}">
        <span>${name}</span>
        <i class="part__track"><i class="part__fill part__fill--accent" style="width:${
  Math.round((value / total) * 100)}%"></i></i>
        <b class="part__weight">${pct(value / total)}</b>
      </div>`).join('')}</div>
    <p class="pane__note">${money(total)} no período, de ${assets.length} ${
  assets.length === 1 ? 'ativo' : 'ativos'}. O maior pagador responde por ${
  pct(top[0].total / total)} de tudo.</p>`;
}

/*
 * Three lights for the three things the screen depends on: whether there is data behind
 * the numbers, whether the watcher on the server is awake, and whether a MetaTrader 5
 * terminal is feeding series prices. They are the same on every page because the watcher
 * and the terminal are the server's, not this screen's.
 */
function paintDots() {
  const light = (id, state, note) => {
    const dot = $(`#${id}`);
    if (!dot) return;
    dot.className = `dot ${state}`;
    const label = $(`#${id}Note`);
    if (label) label.textContent = note;
  };

  const fresh = Math.max(quotes.at ?? 0, funds.at ?? 0, stocks.at ?? 0, coins.at ?? 0, chains.at ?? 0);
  light('dotData',
    fresh ? (Date.now() - fresh < 6 * 3600e3 ? 'on' : 'idle') : 'off',
    fresh ? new Date(fresh).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : 'vazio');

  if (!alertState) light('dotWatch', 'off', 'sem servidor');
  else if (!alertState.on) light('dotWatch', 'idle', 'desligado');
  else light('dotWatch', 'on', `${alertState.watching} em vigia`);

  const feed = alertState?.feed ?? seriesQuotes.feed;
  light('dotFeed', feed === 'mt5' ? 'on' : 'idle', feed === 'mt5' ? 'cotando' : 'sem terminal');
}

function render() {
  paintDots();
  /* The options screen carries no document at all: it reads what B3 published. */
  if (PAGE === 'options') { renderOptions(); return; }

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
  /* The figure answers for the same filter as the table, and steps aside in the essay. */
  $('#reportChart').hidden = explained;
  if (!explained) paintIncomeChart(visible, months);
  $('#foot').innerHTML = '';
  if (explained) renderAnalysis(visible.filter((a) => !a.sold));
  else if (ui.view === 'month') renderMonths(visible, months);
  else renderAssets(visible);
}

/* -------------------------------------------------- the option screen */

const BAND_NOTES = {
  safe: 'delta até 0,15',
  mid: 'delta entre 0,15 e 0,30',
  deep: 'delta acima de 0,30',
  all: 'qualquer delta',
};

/* A delta reads as a number and as a distance at once: 0,12 is far, 0,45 is nearly a
   share. The bar says which without the eye having to compare decimals. */
function deltaCell(delta) {
  if (delta == null) return dash;
  const size = Math.abs(delta);
  const tone = size <= 0.15 ? 'good' : size <= 0.3 ? 'mid' : 'bad';
  return `<span class="gauge" title="cada R$ 1 de queda da ação move a put em R$ ${
    ratio(size)}">
    <b>${ratio(size)}</b>
    <i class="gauge__track"><i class="part__fill part__fill--${tone}" style="width:${
  Math.round(Math.min(size, 1) * 100)}%"></i></i>
  </span>`;
}

const expiryLabel = (expiry) => dayLabel(expiry).slice(0, 5);

/*
 * The dates an option has to live through, and what each one does to it.
 *
 * Results day is a jump without a direction: the balance sheet is as likely to be read
 * well as badly, and the share gaps either way on the session after it. Ex-dividend day
 * is the opposite — the share opens lower by about the dividend, every time, and the
 * model that priced these series does not discount dividends at all, so that drop is
 * missing from every delta on the board. Neither is advice: a series that expires before
 * a date avoids it, one that expires after carries it, and which of those is wanted
 * depends on the operation.
 */
const EVENT_KINDS = {
  earnings: {
    term: 'Balanço',
    say: (ticker, event) => `${ticker} abre balanço em ${dayLabel(event.day)}, ${
      event.days} du antes do vencimento${event.estimated ? ' — data ainda estimada' : ''}. A ação costuma saltar no pregão seguinte, para cima ou para baixo, e esse salto não está no delta.`,
  },
  exDividend: {
    term: 'Data-ex',
    say: (ticker, event) => `${ticker} fica ex-provento em ${dayLabel(event.day)}, ${
      event.days} du antes do vencimento. Nesse dia a ação abre descontada do provento, o que empurra a put para dentro do dinheiro, e o modelo daqui não desconta dividendo.`,
  },
};

function eventsBefore(ticker, expiry) {
  const filed = stocks.data[ticker]?.report;
  if (!filed || !expiry) return [];
  const from = today();
  const found = [
    ['earnings', (filed.dates ?? []).find((date) => date >= from), !!filed.estimated],
    ['exDividend', filed.exDividend, false],
  ];
  return found
    .filter(([, day]) => day && day >= from && day <= expiry)
    .map(([kind, day, estimated]) => ({ kind, day, estimated, days: workdays(from, day) }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

/*
 * How dear the premium is by this share's own standards. A put at 40% volatility says
 * nothing on its own: it is cheap on a share that spent the year at 60% and expensive on
 * one that spent it at 20%. The rank places today between the year's lowest and highest
 * reading; the percentile says how many of those sessions priced under it, which is the
 * fairer number whenever a single panic day stretched the top of the range.
 */
const IV_BANDS = [
  [0.3, 'good', 'barata'],
  [0.7, 'mid', 'na média'],
  [Infinity, 'bad', 'cara'],
];

function volRead(ticker) {
  const read = ivRank.data[ticker];
  if (!read || read.rank == null) return null;
  const [, tone, word] = IV_BANDS.find(([edge]) => read.rank < edge);
  /* High is dear, and dear is what a seller wants: the tone is read from the sell side,
     which is the side this screen is built around. */
  return { ...read, word, tone: tone === 'good' ? 'bad' : tone === 'bad' ? 'good' : 'mid' };
}

/*
 * Whether the series can be got out of, which the number of trades only half answers.
 * A put that traded once and shows no offers cannot be closed at any price on screen;
 * one that traded nothing but is quoted on both sides can. So the cell carries the
 * session's trades, and under them the cost of crossing the book right now — the gap
 * between the best bid and the best ask, as a share of the price between them.
 */
function liquidityCell(one) {
  const spread = one.bid > 0 && one.ask > 0 ? (one.ask - one.bid) / ((one.ask + one.bid) / 2) : null;
  /* Which side is missing decides what can be done, not just how well: a book quoted only
     on the bid can be sold into and not bought back, and only on the ask the reverse. */
  const note = spread != null ? `spread ${pct(spread)}`
    : one.bid > 0 ? `só compra ${plain(one.bid)}`
      : one.ask > 0 ? `só venda ${plain(one.ask)}`
        : 'sem ofertas';
  return `${one.trades || dash} <span class="void" title="${
    one.contracts ? `${whole(one.contracts)} contratos no pregão` : 'nenhum contrato no pregão'
  }">${note}</span>`;
}

/* Where the premium came from, because it decides whether the return is executable. */
function premiumCell(one) {
  if (one.premium == null) return dash;
  return `<span title="${one.quoted
    ? `meio entre compra ${plain(one.bid)} e venda ${plain(one.ask)} no fechamento`
    : 'último negócio, sem as duas pontas no livro'}">${plain(one.premium)}${
    one.quoted ? '' : ' <i class="est">últ.</i>'}</span>`;
}

/*
 * What the chain says about one expiry, read the same way wherever it is shown: the board
 * heads its own table with it, and the calculator carries it above the deal being priced,
 * so a strike is simulated against the same five numbers it was picked on.
 */
function paintOptionSummary(book, expiry) {
  const onBoard = book.series.filter((one) => one.expiry === expiry);
  const visible = onBoard
    .filter((one) => DELTA_BANDS[ui.band](one.delta))
    .filter((one) => !ui.liquid || one.trades > 0)
    .sort(OPTION_SORTERS[ui.optSort]);

  const term = onBoard[0]?.days ?? 0;
  const [soonest] = eventsBefore(book.ticker, expiry);
  const vol = volRead(book.ticker);
  const best = visible.reduce((top, one) => ((one.annual ?? -1) > (top?.annual ?? -1) ? one : top), null);
  $('#optionSummary').innerHTML = [
    ['Ação agora', book.live ? money(book.live) : dash,
      book.close ? `fechou a ${money(book.close)} em ${dayLabel(book.session)}` : 'sem cotação'],
    ['Vencimento', expiryLabel(expiry), `${term} dias úteis · ${onBoard.length} séries`],
    ['Na faixa', String(visible.length),
      `${BAND_NOTES[ui.band]}${ui.liquid ? ' · só com negócio' : ''}`],
    ['Melhor anualizado', best?.annual != null ? percent(best.annual * 100) : dash,
      best ? `${best.ticker} · strike ${plain(best.strike)} · Δ ${
        best.delta == null ? '—' : ratio(Math.abs(best.delta))}` : 'nada na faixa'],
    ...(vol ? [['IV Rank', pct(vol.rank),
      `vol ${percent(vol.iv * 100)} · ${percent(vol.low * 100)} a ${percent(vol.high * 100)} em ${
        vol.days} pregões`]] : []),
    ['Juro do modelo', percent(book.rate * 100), 'CDI de hoje, Banco Central'],
    /* Only while there is one to miss: an empty card would claim the calendar is clear. */
    ...(soonest ? [[EVENT_KINDS[soonest.kind].term, dayLabel(soonest.day),
      `${soonest.days} du antes do vencimento${soonest.estimated ? ' · data estimada' : ''}`]] : []),
  ]
    .map(([term_, value, note]) => `<div><dt>${term_}</dt><dd>${value}<span>${note}</span></dd></div>`)
    .join('');

  return { onBoard, visible };
}

const optionRow = (one) => `
  <tr>
    <td class="ticker">${one.ticker}${
  one.assumed ? ' <i class="est" title="série sem preço próprio: volatilidade herdada do vencimento">vol. estimada</i>' : ''}</td>
    <td class="n">${plain(one.strike)}</td>
    <td>${deltaCell(one.delta)}</td>
    <td>${dayLabel(one.expiry)} <span class="void">${one.days} du</span></td>
    <td class="n">${plainSigned(one.distance == null ? null : one.distance * 100)}</td>
    <td class="n">${premiumCell(one)}</td>
    <td class="n">${one.return == null ? dash : percent(one.return * 100)}</td>
    <td class="n">${one.annual == null ? dash : percent(one.annual * 100)}</td>
    <td class="n">${one.entry == null ? dash : plain(one.entry)}</td>
    <td class="n">${one.vol == null ? dash : percent(one.vol * 100)}</td>
    <td class="n">${liquidityCell(one)}</td>
  </tr>`;

/*
 * The expiry the screen opens on. Weeklies list a handful of strikes and the monthly
 * lists dozens, so the fullest board a few days out is the one worth landing on.
 */
function defaultExpiry(book) {
  const counted = {};
  book.series.forEach((one) => {
    if (one.days >= 2) counted[one.expiry] = (counted[one.expiry] ?? 0) + 1;
  });
  const best = Object.entries(counted).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return best ? best[0] : book.expiries[0] ?? '';
}

/*
 * The band as a shape instead of as sixty rows: what each strike pays over a year, in the
 * order the strikes run, with the share's price of now marked on the same axis. The dot
 * carries the delta, so the two numbers that decide a strike are read in one figure and
 * the table below is left to answer for the details.
 */
function paintBoardChart(book, visible) {
  const box = $('#optChart');
  if (!box) return;
  const points = visible
    .filter((one) => one.annual != null && one.strike > 0)
    .slice()
    .sort((a, b) => a.strike - b.strike)
    .map((one) => ({
      x: one.strike,
      y: one.annual * 100,
      tone: one.delta == null ? 'flat'
        : Math.abs(one.delta) <= 0.15 ? 'good'
          : Math.abs(one.delta) <= 0.3 ? 'mid' : 'bad',
      html: `<b>${one.ticker} · ${percent(one.annual * 100)} ao ano</b>
        <span>strike ${plain(one.strike)} · prêmio ${plain(one.premium)}${
  one.delta == null ? '' : ` · Δ ${ratio(Math.abs(one.delta))}`} · entrada ${
  one.entry == null ? '—' : plain(one.entry)} · ${one.trades || 0} negócios</span>`,
    }));

  /* Two strikes are a segment, not a curve; below that the table says it better. */
  box.hidden = points.length < 3;
  if (box.hidden) return;

  /* The rule is dropped outside the strike range, so the legend follows it or lies. */
  const lowest = points[0].x;
  const highest = points[points.length - 1].x;
  const marked = book.live > 0 && book.live >= lowest && book.live <= highest;
  const rules = marked ? [{ x: book.live, label: `ação ${plain(book.live)}`, tone: 'flat' }] : [];
  $('#strikeLiveKey').hidden = !marked;
  chartJob('board', () => drawCurve($('#strikeChart'), points, {
    tip: $('#strikeTip'), dots: true, rules, formatX: plain,
  }));
  paintBoardRead(book, visible);
}

/* The same board, said in sentences: what it pays, what it costs and what it can fill. */
function paintBoardRead(book, visible) {
  const out = $('#boardRead');
  if (!out) return;
  const best = visible.reduce((top, one) => ((one.annual ?? -1) > (top?.annual ?? -1) ? one : top), null);
  const traded = visible.filter((one) => one.trades > 0).length;
  const quoted = visible.filter((one) => one.quoted).length;
  const flags = [];

  if (best?.annual != null) {
    const over = best.annual - book.rate;
    flags.push([over > 0 ? 'good' : 'bad',
      `Melhor da faixa paga ${percent(best.annual * 100)} ao ano, ${
        over > 0 ? `${percent(over * 100)} acima` : `${percent(-over * 100)} abaixo`} do CDI.`,
      best.ticker]);
  }
  if (best?.entry != null && book.live) {
    flags.push([best.entry <= book.live ? 'good' : 'mid',
      `Sendo exercido, a ação entra a ${plain(best.entry)} — ${
        plainSigned((best.entry / book.live - 1) * 100)} contra os ${plain(book.live)} de hoje.`,
      `strike ${plain(best.strike)}`]);
  }
  flags.push([traded === visible.length ? 'good' : traded ? 'mid' : 'bad',
    `${traded} de ${visible.length} séries negociaram no pregão. O que não negociou tem preço de outro dia.`,
    `${quoted} com as duas pontas`]);
  if (best?.delta != null) {
    const size = Math.abs(best.delta);
    flags.push([size <= 0.15 ? 'good' : size <= 0.3 ? 'mid' : 'bad',
      `O delta da melhor série é ${ratio(size)}: pelo modelo, ${pct(size)} de chance de ser exercida.`,
      `${best.days} du`]);
  }
  const vol = volRead(book.ticker);
  if (vol) {
    flags.push([vol.tone,
      `A volatilidade de ${percent(vol.iv * 100)} está no IV Rank ${pct(vol.rank)} do próprio ano de ${
        book.ticker}: a opção está ${vol.word} contra a mediana de ${percent(vol.median * 100)}. ${pct(vol.percentile)} dos pregões do ano fecharam abaixo disso. Prêmio alto favorece quem vende e pesa contra quem compra, e uma volatilidade esticada costuma voltar para a mediana.`,
      `${vol.days} pregões`]);
  }
  eventsBefore(book.ticker, ui.expiry).forEach((event) => {
    flags.push(['bad', EVENT_KINDS[event.kind].say(book.ticker, event), `${event.days} du`]);
  });

  out.innerHTML = `<ul class="flags">${flags
    .map(([tone, text, note]) => `<li class="flag flag--${tone}"><span>${text}</span><b>${note}</b></li>`)
    .join('')}</ul>`;
}

function renderOptions() {
  if (!watch.includes(ui.under)) ui.under = watch[0] ?? '';

  const view = ui.optView;
  const guided = view === 'guide';
  [...$('#optViews').children]
    .forEach((button) => button.classList.toggle('is-on', button.dataset.optview === view));
  $('#optSheet').hidden = view !== 'board';
  $('#optCalc').hidden = view !== 'calc';
  $('#optBook').hidden = view !== 'book';
  $('#optGuide').hidden = !guided;
  /* The board and the guide read one expiry at a time; the desk reads the whole chain. */
  $('#optFilters').hidden = view === 'calc' || view === 'book';
  /* Turned on again by the board itself, and only once it knows it has a curve to draw. */
  $('#optChart').hidden = true;

  $('#unders').innerHTML = watch
    .map((ticker) => `<button type="button" data-under="${ticker}"${
      ticker === ui.under ? ' class="is-on"' : ''}>${ticker}${
      watch.length > 1 ? `<i class="shed" data-shed="${ticker}" title="Deixar de seguir ${ticker}">×</i>` : ''
    }</button>`)
    .join('');
  [...$('#bands').children]
    .forEach((button) => button.classList.toggle('is-on', button.dataset.band === ui.band));
  $('#liquid').checked = ui.liquid;
  $('#optSort').value = ui.optSort;

  if (view === 'book') { renderOptionBook(); return; }

  const book = ui.under ? bookOf(ui.under) : null;
  if (view === 'calc') { renderCalc(book); return; }

  if (!book || !book.series.length) {
    $('#period').textContent = '';
    $('#optionSummary').innerHTML = '';
    $('#expiry').innerHTML = '';
    $('#optSheet').innerHTML = `
      <div class="blank">
        <h1>${ui.under ? `Sem séries para ${ui.under}` : 'Nenhum ativo seguido'}</h1>
        <p>${ui.under
    ? 'A B3 só publica o que negociou no pregão, e nenhuma put deste ativo negociou. Clique em Atualizar, ou siga outro ativo.'
    : 'Adicione um ticker no campo acima para ver as puts listadas para ele.'}</p>
      </div>`;
    if (guided) renderOptionGuide(null, [], []);
    return;
  }

  if (!book.expiries.includes(ui.expiry)) ui.expiry = defaultExpiry(book);
  $('#expiry').innerHTML = book.expiries
    .map((expiry) => {
      const days = book.series.find((one) => one.expiry === expiry).days;
      return `<option value="${expiry}"${expiry === ui.expiry ? ' selected' : ''}>${
        dayLabel(expiry)} · ${days} du</option>`;
    })
    .join('');

  $('#period').textContent = `${book.ticker} · pregão de ${dayLabel(book.session)}`;
  const { onBoard, visible } = paintOptionSummary(book, ui.expiry);

  if (guided) { renderOptionGuide(book, onBoard, visible); return; }

  paintBoardChart(book, visible);

  $('#optSheet').innerHTML = visible.length ? `
    <table>
      <thead>
        <tr>
          <th scope="col">Série</th>
          <th scope="col" class="n">Strike</th>
          <th scope="col">Delta</th>
          <th scope="col">Vencimento</th>
          <th scope="col" class="n" title="strike contra o preço de agora">Dist.</th>
          <th scope="col" class="n">Prêmio</th>
          <th scope="col" class="n" title="prêmio sobre o strike">Retorno</th>
          <th scope="col" class="n" title="o mesmo retorno esticado para 252 dias úteis">Anual</th>
          <th scope="col" class="n" title="strike menos prêmio: o preço da ação se for exercida">Entrada</th>
          <th scope="col" class="n" title="volatilidade implícita no prêmio do fechamento">Vol.</th>
          <th scope="col" class="n" title="negócios fechados no pregão, e o custo de atravessar o book agora">Neg.</th>
        </tr>
      </thead>
      <tbody>${visible.map(optionRow).join('')}</tbody>
    </table>` : `
    <div class="blank">
      <h1>Nada nesta faixa</h1>
      <p>Nenhuma série de ${book.ticker} em ${dayLabel(ui.expiry)} com ${
  BAND_NOTES[ui.band]}${ui.liquid ? ' e negócio no pregão' : ''}. Abra a faixa ou troque o vencimento.</p>
    </div>`;
}

/*
 * The guide is written out of the same constants the board is filtered with, so the
 * explanation and the screen cannot drift apart: change a band and the text changes.
 */
const GUIDE_COLUMNS = [
  ['Série', 'O código da put na B3: raiz do ativo, uma letra para o mês de vencimento e um número. É por ele que a ordem vai à corretora.',
    'Letras de put vão de M (janeiro) a X (dezembro). Duas séries do mesmo ativo com letras diferentes vencem em meses diferentes, por mais parecido que seja o número.'],
  ['Strike', 'O preço pelo qual você se compromete a comprar a ação se for exercido.',
    'É o capital que a venda imobiliza: cada opção vale uma ação e o lote padrão é 100, então uma série de strike R$ 13 prende R$ 1.300 por lote vendido.'],
  ['Delta', 'Quanto o prêmio da put se move para cada R$ 1 que a ação cai. Sai de Black-Scholes, com a volatilidade tirada do prêmio do fechamento e o delta recalculado no preço de agora.',
    'Em módulo é a aproximação usual da chance de terminar exercida: 0,15 é cerca de 15%. A barra ao lado diz o mesmo sem obrigar a comparar decimais.'],
  ['Vencimento', 'A data em que a série expira e quantos dias úteis faltam até lá, contados como a B3 conta: sem fim de semana e sem feriado.',
    'As mensais vencem na terceira sexta-feira, e caem para a quinta quando a sexta é feriado; as semanais vencem nas outras sextas e listam bem menos strikes.'],
  ['Dist.', 'O strike contra o preço de agora, em porcentagem.',
    'Negativo é strike abaixo do preço — o normal para quem vende put e não quer ser exercido. Quanto mais negativo, mais a ação precisa cair para o exercício chegar.'],
  ['Prêmio', 'O que entra no seu bolso por ação vendida. É o meio entre a melhor compra e a melhor venda quando as duas pontas existem no livro.',
    'Quando não existem, é o último negócio, e a célula vem marcada <i class="est">últ.</i> — esse preço pode ser de outro dia e não é executável.'],
  ['Retorno', 'Prêmio dividido pelo strike: o que a venda paga contra o capital que o strike imobiliza.',
    'Não é prêmio sobre o preço da ação. Quem vende put coberta em caixa precisa do strike disponível, não do preço de tela.'],
  ['Anual', 'O mesmo retorno esticado para 252 dias úteis, com juro composto.',
    'Serve para comparar séries de prazos diferentes na mesma régua. Não é o que se ganha no ano: supõe repetir a operação o ano inteiro nas mesmas condições.'],
  ['Entrada', 'Strike menos prêmio: o preço efetivo da ação se a put for exercida.',
    'É o número que decide se ser exercido é problema ou é o objetivo. Se a entrada não for um preço que você pagaria pela ação, a série está errada.'],
  ['Vol.', 'A volatilidade anual implícita no prêmio: a que faz o modelo concordar com o preço que a série negociou.',
    'Alta significa prêmio gordo e risco caro ao mesmo tempo. Série sem preço próprio herda a mediana do seu vencimento e aparece marcada como estimada.'],
  ['Neg.', 'Quantos negócios aquela série fechou no pregão, e embaixo o spread: a distância entre a melhor oferta de compra e a de venda, em porcentagem do meio entre as duas.',
    'São as duas metades da liquidez, e elas não dizem a mesma coisa: negócio é o que já aconteceu, spread é o que dá para fazer agora. Atravessar um spread de 20% torra um quinto do prêmio só na ida. <b>só compra</b> é livro com oferta apenas do lado comprador — dá para vender nele, não dá para recomprar; <b>só venda</b> é o contrário; <b>sem ofertas</b> é livro vazio e o prêmio da linha é um negócio antigo, não um preço. O total de contratos do dia está no título da célula, e o filtro <b>Só com negócio</b> tira as paradas do quadro.'],
];

const GUIDE_STEPS = [
  ['A faixa de delta, primeiro', 'Que papel a operação tem?',
    'A faixa decide a operação antes do prêmio. <b>Até 0,15</b> é vender para embolsar o prêmio e não ser exercido. <b>0,15 a 0,30</b> aceita exercício de vez em quando. <b>Acima de 0,30</b> é, na prática, montar posição na ação com desconto — e a tela abre na primeira faixa por isso.'],
  ['O vencimento', 'Por quanto tempo o capital fica preso?',
    'Prazo curto paga pouco em reais e muito no anualizado, e erra menos longe porque há menos tempo para a ação andar. Prazo longo prende capital e exposição por semanas. O seletor mostra os dias úteis de cada data, e a tela abre no quadro mais cheio — o mensal, não a semanal de cinco strikes.'],
  ['A liquidez', 'Dá para executar esse preço?',
    'Exija negócio no pregão e, de preferência, prêmio sem a marca <i class="est">últ.</i>: as duas pontas no livro significam um preço que poderia ter sido batido. Retorno bonito em série parada costuma ser um negócio velho e solitário.'],
  ['O anualizado dentro da faixa', 'Qual paga melhor pelo mesmo risco?',
    'Com a faixa e o vencimento fixos, o anualizado é a única comparação justa entre strikes. Comparar prêmio absoluto premia sempre o strike mais alto, que é também o mais perto de ser exercido.'],
  ['A entrada', 'E se for exercido?',
    'Venda put só em strike cuja entrada você aceitaria pagar pela ação — porque, sendo exercido, é exatamente isso que acontece. Essa é a diferença entre uma venda de put e uma aposta.'],
  ['O caixa', 'O dinheiro está lá?',
    'Strike vezes 100 vezes o número de lotes é o que precisa estar disponível para a venda ser coberta em caixa. Vendida a descoberto, a corretora exige margem e a perda não tem o limite do capital reservado.'],
];

/*
 * O caminho inteiro numa tabela só. Cada passo diz em que tela acontece, porque a
 * sequência é a mesma toda vez e não deveria precisar ser remontada de memória.
 */
const GUIDE_FLOW = [
  ['1. Escolher a série', 'No <b>Quadro</b>, na ordem dos seis passos acima: faixa de delta, vencimento, liquidez, anualizado, entrada e caixa.',
    'Daqui sai uma coisa só, o código da série. É ele que a corretora entende e é por ele que as outras telas encontram a operação.'],
  ['2. Simular', 'Na <b>Calculadora</b>, com o código, a quantidade e a corretagem em <b>Custos</b>. Ela devolve prêmio bruto e líquido, capital imobilizado, preço de zero a zero, retorno, anualizado e o resultado faixa a faixa de preço.',
    'Se o anualizado não compensa prender o strike pelo prazo inteiro, o lugar de descobrir isso é aqui, antes da ordem existir.'],
  ['3. Mandar a ordem', 'Na corretora: venda de PUT, o código da série, quantidade em múltiplos de 100 e ordem <b>limitada</b> no prêmio que a Calculadora usou.',
    'A mercado numa série parada é o jeito mais rápido de receber bem menos do que foi simulado. Coberta em caixa, o strike vezes a quantidade fica bloqueado até o fim; a descoberto, a corretora exige margem e a perda não tem o limite do capital reservado.'],
  ['4. Registrar', 'Em <b>Posições</b>, no formulário do topo: série, quantidade, o prêmio efetivamente recebido e os custos efetivamente cobrados.',
    'O registro guarda também o preço da ação naquele instante. É contra ele que a variação desde a entrada é medida depois, e é o que permite a conta de exercício fazer sentido.'],
  ['5. Acompanhar', 'O cartão passa a mostrar a ação de agora, a série reprecificada nesse preço, o resultado aberto, quanto do prêmio já foi capturado, o delta de hoje, quanto do prazo já andou e a regra de saída que está valendo.',
    'Com a chave do WhatsApp ligada, o servidor avisa sozinho, uma vez por operação, quando o capturado chega ao gatilho. O aviso é um chamado para olhar, não uma ordem para encerrar.'],
  ['6. A decisão nos 50%', 'Metade do prêmio capturada significa que a outra metade é tudo o que ainda há para ganhar — com o mesmo risco de exercício do primeiro dia, e normalmente com mais da metade do prazo pela frente.',
    'Recomprar ali custa a metade que sobrou, e libera o strike para uma série nova de prazo cheio. A pergunta é sempre a mesma: o que ainda falta ganhar paga o que ainda falta arriscar? Se a resposta for não, encerre; se o capital não tiver para onde ir, deixar correr não é erro.'],
  ['7. Ou ficar até o fim', 'Acima do strike no vencimento, a put vira pó: nada a fazer, nada a pagar, o prêmio inteiro fica e o capital desbloqueia sozinho no dia seguinte.',
    'Foi por isso que o cartão passou por <b>Deixar vencer</b> — faltando até 3 dias úteis com delta até 0,05, recomprar só gastaria corretagem para encerrar o que morre de graça. A operação continua aparecendo até ser encerrada na tela.'],
  ['8. Se a ação andar contra', 'A ação caindo em direção ao strike, o delta sobe e o cartão muda de etiqueta sozinho: <b>Atenção</b> quando a ação fura o preço de entrada, <b>Rolar</b> perto do vencimento ainda com risco, <b>Encerrar ou rolar</b> quando o delta passa de 0,45.',
    'Rolar é recomprar a série atual e vender outra, mais longa ou de strike menor, de preferência sem custo líquido. Aceitar o exercício é a outra saída legítima — e a melhor delas se a <b>Entrada</b> sempre foi um preço que valia pagar pela ação.'],
  ['9. Encerrar na tela', 'Recomprada a série, ou vencida, digite o prêmio de saída no cartão. A operação sai das abertas e vai para a tabela do que já foi realizado, com o resultado fechado.',
    'É o que tira a posição da lista que o vigia acompanha e apaga o registro do aviso já enviado. Enquanto não for encerrada na tela, ela continua sendo acompanhada e reprecificada.'],
  ['10. O imposto, depois', 'O resultado de opções é apurado por mês, não por operação: somam-se ganhos e perdas do mês inteiro, e o que sobrar positivo paga 15% (20% em day trade) por DARF até o último dia útil do mês seguinte.',
    'Perdas de meses anteriores compensam ganhos futuros da mesma modalidade. Por isso <b>Custos</b> na Calculadora é corretagem e taxas, nunca imposto: imposto não é despesa de uma operação isolada.'],
];

/*
 * O que acontece fora da tela: o que a corretora exige, onde a opção fica, como o
 * exercício funciona e o que sobra para você fazer. São fatos da B3, não do modelo.
 */
const GUIDE_MECHANICS = [
  ['O que se vende', 'Não um papel, um compromisso. Vender uma put é receber o prêmio hoje e assumir a obrigação de comprar as ações pelo strike, se o comprador exercer. O direito é dele; a obrigação é sua.',
    'Você não pode desistir. Sair da obrigação só recomprando a mesma série no mercado, o que depende de haver alguém vendendo.'],
  ['O que a corretora exige', 'Conta com derivativos habilitados: assinar o termo de opções e ter perfil de investidor compatível. Em muitas corretoras a tela de opções nem aparece antes disso.',
    'Venda de put pede garantia depositada, então a conta precisa ter o que dar em garantia antes da ordem, não depois.'],
  ['Como a ordem vai', 'Pelo código da série, em quantidade múltipla de 100, e sempre <b>limitada</b> no prêmio. O livro de opções é raso: uma ordem a mercado varre o que houver.',
    'A corretagem de opções costuma existir mesmo onde a de ações é zero, e a tabela é por ordem, não por lote. Vale conferir antes de fatiar a operação em várias ordens.'],
  ['Onde a opção fica', 'Na central depositária da B3, registrada no seu CPF, como qualquer ação. A corretora é intermediária, não guardiã: se ela quebrar, a posição continua sendo sua na B3.',
    'No extrato, a posição vendida aparece negativa — você é o <i>lançador</i> da série. O comprador é o <i>titular</i>.'],
  ['A garantia', 'A B3 calcula a margem por risco da carteira inteira, não por uma fórmula fixa, e a recalcula todo dia. Aceita dinheiro, Tesouro, ações e outros ativos, cada um com deságio.',
    'Por isso a tela trabalha com strike × quantidade em caixa: não é a exigência da B3, é a disciplina de quem vende put para comprar a ação. Com caixa cheio, chamada de margem não acontece.'],
  ['O prêmio', 'Entra na liquidação do negócio, e não no mesmo instante. Confira no extrato da corretora qual dia ele aparece — para opções a liquidação é mais rápida que a das ações.',
    'Opção de ação não tem ajuste diário: o prêmio é pago uma vez, no início. O que varia dia a dia é a garantia exigida, não o caixa.'],
  ['Enquanto está aberta', 'A posição é marcada a mercado no extrato, com valor negativo enquanto a série valer alguma coisa. Esse número não é prejuízo: é o custo de encerrar hoje.',
    'O resultado só existe de verdade em dois momentos — quando você recompra a série, ou quando ela vence.'],
  ['Sair antes do fim', 'Operação inversa: comprar a mesma série, na mesma quantidade. A posição zera e o resultado é o prêmio recebido menos o prêmio pago menos os custos.',
    'É o número que o cartão chama de <b>recomprar custa</b>. Não precisa ser tudo: recomprar metade dos lotes reduz a obrigação pela metade.'],
  ['Os quatro avisos', 'Com o vigia ligado, cada posição aberta é reprecificada de minuto em minuto no servidor e rende até quatro mensagens, cada uma uma vez só: <b>prêmio capturado</b> chegou ao gatilho e dá para recomprar; <b>resultado contra</b> passou de um prêmio inteiro no vermelho; <b>delta</b> passou do limite e a série virou risco de exercício; <b>a ação tocou o strike</b>.',
    'Os dois primeiros dizem quando encerrar com lucro ou cortar; o terceiro é o aviso de rolar; o quarto é só um marco, porque tocar o strike não exerce ninguém. Uma vez por posição e por tipo: uma ação que fica oscilando em volta do strike avisa uma vez, não a cada minuto.'],
  ['Put de ação na B3 é europeia', 'Só pode ser exercida no vencimento. Por mais que a ação caia antes disso, ninguém exerce você no meio do caminho — é a coluna <b>Mod.</b> das listas de opções, <i>E</i> em toda put de ação.',
    'A call é que costuma ser americana, exercível a qualquer momento. Quem vende put tem uma data única para se preocupar, e é a terceira sexta-feira do mês nas séries mensais.'],
  ['No dia do vencimento', 'A ação fechando <b>acima</b> do strike, a put vira pó: nada a fazer, nada a pagar, o prêmio inteiro fica e a garantia libera.',
    'Fechando <b>abaixo</b>, a B3 exerce automaticamente as opções dentro do dinheiro e sorteia entre os lançadores quem entrega. Com a série vendida em aberto, conte com ser exercido.'],
  ['Sendo exercido', 'Você compra as ações pelo strike, na quantidade vendida. A compra liquida como qualquer negócio à vista, em D+2, e o dinheiro precisa estar lá nesse dia.',
    'As ações entram na sua custódia e o prêmio recebido abate o custo de aquisição — é exatamente a coluna <b>Entrada</b>, strike menos prêmio. Confirme no informe de rendimentos da corretora como ela registrou.'],
  ['Não querendo ser exercido', 'Recompre a série antes do fim do pregão de vencimento. Depois do encerramento não há mais o que fazer: o exercício é automático.',
    'É por isso que a regra <b>Rolar</b> aparece faltando poucos dias úteis com delta ainda alto. Rolar é recomprar a atual e vender outra, mais longa ou de strike menor, de preferência sem custo líquido.'],
  ['Os custos', 'Corretagem e taxas da B3 na venda, de novo na recompra, e mais uma vez na compra das ações se houver exercício — essa última com os custos de um negócio à vista normal.',
    'Algumas corretoras cobram taxa própria de exercício. São esses números, e só esses, que entram em <b>Custos</b> na Calculadora.'],
  ['O imposto', 'Opção é apurada por mês: somam-se ganhos e perdas do mês, e o que sobrar positivo paga 15% (20% em day trade) por DARF até o último dia útil do mês seguinte.',
    'A isenção de R$ 20 mil em vendas é só para ações à vista e não vale para opções. Perdas anteriores compensam ganhos futuros da mesma modalidade, o que torna o controle mensal obrigatório.'],
  ['O que pode dar errado', 'Não haver ponta para recomprar numa série parada; a ação abrir em gap muito abaixo do strike; a garantia subir e virar chamada de margem numa venda sem caixa cheio.',
    'A perda máxima de uma put vendida é o strike menos o prêmio, vezes a quantidade, e acontece com a ação a zero. É um número grande, e é o motivo de a <b>Entrada</b> ser a última pergunta antes da ordem.'],
];

const GUIDE_TRAPS = [
  ['Prêmio marcado <i class="est">últ.</i>', 'Um negócio só, possivelmente de outro pregão, sem ninguém do outro lado agora.',
    'Trate o retorno como indicativo e confira o livro antes de mandar ordem.'],
  ['Anualizado na casa das centenas', 'Série muito dentro do dinheiro: o prêmio é quase todo valor intrínseco, não renda.',
    'A faixa padrão já deixa essas de fora. Ver o número não é achar dinheiro na rua.'],
  ['<i class="est">vol. estimada</i> na série', 'A série não formou preço próprio e herdou a volatilidade mediana do vencimento.',
    'O delta dela é palpite informado, não medida. Prefira série que negociou.'],
  ['Prêmio de ontem, ação de agora', 'O arquivo da B3 é de fechamento; a cotação do topo é de agora.',
    'Quanto mais a ação andou desde o pregão, menos o prêmio serve de referência. Compare a distância com o que a ação já fez hoje.'],
  ['Delta lido como probabilidade', 'O delta é a inclinação do modelo, não uma chance: ele supõe a volatilidade de hoje parada até o fim e não sabe do dividendo que desconta a ação no meio da janela.',
    'Use o delta para ordenar risco entre strikes, não como a chance real de exercício.'],
  ['Data marcada dentro da janela', 'Duas datas mexem na ação e não estão no prêmio: o balanço, que faz o preço saltar sem dizer para que lado, e a data-ex do provento, que desconta a ação do valor distribuído e empurra a put para dentro do dinheiro.',
    'O aviso aparece no quadro, na calculadora e na posição quando a data cai antes do vencimento. Vencimento anterior à data evita o pedaço; quem vende prêmio às vezes quer justamente atravessar o balanço, porque é isso que engorda a volatilidade implícita. A data-ex não tem esse consolo: o desconto é certo e o modelo daqui não o prevê. A data de balanço só aparece quando a fonte a publica para aquele ativo — ausência de aviso não é garantia de pregão limpo.'],
  ['Volatilidade lida sem a régua do próprio ativo', 'Uma vol. de 40% não é cara nem barata: é cara num ativo que passou o ano em 20% e barata num que passou em 60%.',
    'O cartão <b>IV Rank</b> resolve isso comparando a volatilidade de hoje com a faixa do último ano do mesmo ativo — 0% é a mínima do ano, 100% a máxima. Rank alto é prêmio gordo, bom para quem vende e ruim para quem compra; rank baixo é o contrário. A faixa se estica com um único dia de pânico, então o resumo também traz a mediana. A série é montada do arquivo anual da B3 e precisa de ao menos 20 pregões para existir.'],
  ['Comprar a ação assim que ela tocar o strike', 'Não zera nada. A obrigação da put continua aberta e você passa a ter a ação <i>mais</i> a obrigação de comprar outro tanto no vencimento — exposição dobrada, não protegida.',
    'Quem vende put já escolheu comprar a ação pelo strike, e a data disso é o vencimento. Querendo a ação antes, o caminho é recomprar a série e comprar as ações no mercado; querendo sair do risco, é só recomprar a série.'],
  ['Vencimento a poucos dias úteis', 'Perto do fim, o delta vira degrau: uma queda pequena muda muito a chance de exercício.',
    'O prêmio que sobra ali costuma não pagar o susto.'],
];

const guideRows = (rows) => `
  <table>
    <tbody>${rows.map(([head, lead, note]) => `
      <tr>
        <th scope="row">${head}</th>
        <td>${lead}${note ? `<span class="method__alt">${note}</span>` : ''}</td>
      </tr>`).join('')}
    </tbody>
  </table>`;

/*
 * A mesma operação contada com os números do quadro de agora, um lote só. Sai da série
 * que mais negociou dentro da faixa, porque é a que teria ponta para ser executada.
 */
function guideWalkthrough(book, visible) {
  const tradable = visible.filter((one) => one.premium > 0 && one.days > 0);
  const busiest = (rows) => rows.reduce((top, one) => (
    one.trades > (top?.trades ?? -1) ? one : top), null);
  /*
   * Um vencimento de dois dias com um prêmio parado anualiza para um número que ninguém
   * acredita, e um exemplo só vale o que valem os números dentro dele.
   */
  const pick = busiest(tradable.filter((one) => one.days >= 5 && one.vol > 0 && one.vol < 1))
    ?? busiest(tradable);
  if (!pick) {
    return '<p>Nenhuma série da faixa negociou hoje, então não há exemplo honesto para montar.</p>';
  }
  const gross = pick.premium * LOT;
  const capital = pick.strike * LOT;
  const below = pick.strike - 1;
  /* Poucos dias úteis viram um número anual grande demais para significar alguma coisa. */
  const annual = pick.days >= 5
    ? ` — ${percent(pick.annual * 100)} na régua anual`
    : ' — com tão poucos dias, a régua anual não diz nada';
  const loss = (below - pick.entry) * LOT;
  return [
    `<b>Vender 1 lote de ${pick.ticker}</b> — put de ${book.ticker}, strike ${
      plain(pick.strike)}, vencendo em ${dayLabel(pick.expiry)}, a ${pick.days} dias úteis.`,
    `<b>Entra agora:</b> ${money(gross)} de prêmio, 100 ações a ${plain(pick.premium)}, menos a
     corretagem. <b>Fica preso:</b> ${money(capital)}, o strike do lote, que é o que você
     precisa ter para comprar a ação se for exercido.`,
    `<b>Até o pregão de vencimento nada acontece</b>, porque put de ação na B3 é europeia.
     A posição aparece marcada a mercado no extrato, e a tela mostra quanto custaria
     recomprá-la hoje.`,
    `<b>Vencendo acima de ${plain(pick.strike)}:</b> a put vira pó. Você fica com os
     ${money(gross)}, ${percent(pick.return * 100)} sobre o capital preso em ${pick.days} dias
     úteis${annual}. Não há o que fazer nem o que pagar.`,
    `<b>Vencendo abaixo:</b> você compra as 100 ações a ${plain(pick.strike)}, desembolsa
     ${money(capital)} em D+2 e fica com a ação a ${plain(pick.entry)} de custo, contando o
     prêmio. Com a ação a ${plain(below)} no dia, isso é ${money(loss)} de resultado.`,
    `<b>No pior caso</b>, a ação a zero, a perda do lote é ${money(pick.entry * LOT)}. É o
     número que decide se a série serve: só venda em strike cuja entrada de ${
      plain(pick.entry)} você pagaria pela ação de qualquer jeito.`,
  ].map((line) => `<p>${line}</p>`).join('');
}

/* What the guide says, said about the board on screen right now. */
function guideToday(book, onBoard, visible) {
  if (!book) {
    return '<p>Nenhum ativo seguido, então não há quadro para ler junto com o guia.</p>';
  }
  const traded = onBoard.filter((one) => one.trades > 0).length;
  const best = visible.reduce((top, one) => ((one.annual ?? -1) > (top?.annual ?? -1) ? one : top), null);
  const term = onBoard[0]?.days ?? 0;
  const lines = [
    `<b>${book.ticker}</b> fechou a ${money(book.close)} no pregão de ${dayLabel(book.session)}${
      book.live && book.live !== book.close ? ` e está a ${money(book.live)} agora` : ''}.
     O vencimento aberto é ${dayLabel(ui.expiry)}, a ${term} dias úteis, com ${onBoard.length}
     ${onBoard.length === 1 ? 'série listada' : 'séries listadas'} e ${traded} com negócio no pregão.`,
    `Com ${BAND_NOTES[ui.band]}${ui.liquid ? ' e só o que negociou' : ''}, ${
      visible.length === 0 ? 'nenhuma série passa' : visible.length === 1 ? 'uma série passa'
        : `${visible.length} séries passam`} o filtro.`,
  ];
  if (best && best.premium != null) {
    lines.push(`A que mais paga ali é <b>${best.ticker}</b>, strike ${plain(best.strike)}${
      best.delta == null ? '' : ` e delta ${ratio(Math.abs(best.delta))}`}: prêmio de ${
      plain(best.premium)} por ação, ${percent(best.return * 100)} sobre o strike em ${
      best.days} dias úteis, ${percent(best.annual * 100)} na régua anual. Sendo exercida, a
      ação entra a ${plain(best.entry)}, ${plainSigned((best.entry / book.live - 1) * 100)}%
      contra o preço de agora, e o lote de 100 imobiliza ${money(best.strike * 100)}.`);
    if (!best.quoted) {
      lines.push('Esse prêmio é um último negócio, não um meio de livro: confirme a ponta antes de contar com ele.');
    }
  }
  return lines.map((line) => `<p>${line}</p>`).join('');
}

function renderOptionGuide(book, onBoard, visible) {
  $('#optGuide').innerHTML = `
    <section class="method method--guide">
      <h2>Como ler o quadro</h2>
      <p>
        A tela lista as puts que a B3 publicou para o ativo seguido, um quadro por
        vencimento. Vender uma put é receber um prêmio hoje pelo compromisso de comprar a
        ação pelo strike até o vencimento: enquanto a ação ficar acima do strike, o prêmio
        é o resultado; abaixo dele, você compra a ação — e o preço dessa compra é a coluna
        <b>Entrada</b>. Strike, delta e vencimento são as três colunas em que a escolha é
        feita; o resto do quadro existe para conferir cada uma delas.
      </p>
      <div class="scroll">${guideRows(GUIDE_COLUMNS)}</div>

      <h3>O caminho completo, da escolha ao vencimento</h3>
      <p>
        Dez passos, sempre os mesmos, em quatro telas e na corretora. Os detalhes de cada
        um estão nas seções seguintes; esta tabela é a ordem em que eles acontecem.
      </p>
      <div class="scroll">${guideRows(GUIDE_FLOW)}</div>

      <h3>Como escolher uma série</h3>
      <p>Nesta ordem, porque cada passo só faz sentido depois do anterior.</p>
      <div class="scroll">${guideRows(GUIDE_STEPS)}</div>

      <h3>Quando sair, depois de vendida</h3>
      <p>
        As regras que a aba <b>Posições</b> aplica a cada operação aberta, na ordem em que
        são testadas: vale a primeira que bater, e é ela que aparece na etiqueta do cartão.
      </p>
      ${guideRows(EXIT_RULES.sell.map((rule) => [rule.verdict, rule.why, '']))}

      <h3>A mecânica, fora da tela</h3>
      <p>
        O que acontece na corretora, na B3 e na sua conta — do que é preciso ter antes da
        primeira ordem até o que fazer no dia em que a put é exercida.
      </p>
      <div class="scroll">${guideRows(GUIDE_MECHANICS)}</div>

      <h3>Uma operação inteira, com os números de hoje</h3>
      ${guideWalkthrough(book, visible)}

      <h3>No quadro de agora</h3>
      ${guideToday(book, onBoard, visible)}

      <h3>Onde o número engana</h3>
      <div class="scroll">${guideRows(GUIDE_TRAPS)}</div>

      <h3>De onde vêm os números</h3>
      <p>
        Strike, vencimento, último negócio, melhores ofertas e quantidade negociada saem do
        arquivo de fechamento que a B3 publica a cada pregão — só o que negociou naquele dia
        está lá. A cotação da ação no topo vem do mesmo proxy que cota o resto do site, e é
        de agora. A B3 não publica gregas: a volatilidade implícita é invertida do prêmio de
        cada série por bisseção e o delta é recalculado com o preço de agora e os dias úteis
        que faltam. O juro do modelo é o CDI do dia, do Banco Central. Com um terminal
        MetaTrader 5 ligado à ponte <b>mt5feed.py</b>, as séries em que há posição aberta
        deixam de ser estimadas e passam a ser marcadas pela cotação do próprio terminal,
        e o cartão diz qual dos dois preços está usando. Nada aqui é recomendação, e o
        delta é um modelo, não a probabilidade real de exercício.
      </p>
    </section>`;
}

/* -------------------------------------------------- the trade desk */

/* B3 quotes equity options per share and trades them in lots of a hundred. */
const LOT = 100;

/*
 * Pricing a chain inverts a volatility per series, so the same share is not priced twice
 * in one paint. The stamp of what was fetched is what makes a cached book stale.
 */
let deskBooks = { stamp: '', books: new Map() };

function bookOf(ticker) {
  const stamp = `${chains.at}:${quotes.at}:${spots.at}:${today()}`;
  if (deskBooks.stamp !== stamp) deskBooks = { stamp, books: new Map() };
  if (!deskBooks.books.has(ticker)) deskBooks.books.set(ticker, optionBook(ticker));
  return deskBooks.books.get(ticker);
}

const seriesOf = (ticker, code) => bookOf(ticker)?.series.find((one) => one.ticker === code) ?? null;

/* A position still open is priced whether or not its share is still being followed. */
const openTickers = () => [...new Set(optionTrades.filter((t) => t.exit == null).map((t) => t.ticker))];
const chainTickers = () => [...new Set([...watch, ...openTickers()])];

/* -------- the calculator */

/*
 * What a deal pays, on the numbers the form carries rather than on the board's own: the
 * premium is editable because an order fills where it fills, not where the session closed.
 */
function dealOf() {
  const one = ui.under ? seriesOf(ui.under, ui.calc.series) : null;
  if (!one) return null;

  const book = bookOf(ui.under);
  const premium = ui.calc.premium ?? one.premium;
  const qty = ui.calc.qty;
  if (!(premium > 0) || !(qty > 0)) return null;

  const fees = ui.calc.fees > 0 ? ui.calc.fees : 0;
  const sold = ui.calc.side === 'sell';
  const gross = premium * qty;
  /* Cash in for a sale, cash out for a purchase, costs always against you. */
  const net = sold ? gross - fees : -(gross + fees);
  const capital = one.strike * qty;
  const breakeven = one.strike - premium;
  const ret = sold ? net / capital : null;
  const annual = ret != null && one.days > 0 ? (1 + ret) ** (YEAR / one.days) - 1 : null;
  /* At expiry the put is worth its intrinsic value and nothing else. */
  const payoff = (spot) => net + (sold ? -1 : 1) * Math.max(0, one.strike - spot) * qty;

  return {
    one, book, premium, qty, fees, sold, gross, net, capital, breakeven, ret, annual, payoff,
    live: book?.live ?? null,
    lots: qty / LOT,
    chance: one.delta == null ? null : Math.abs(one.delta),
  };
}

/* The prices worth naming: where you stand today, where the deal turns, where it hurts. */
function dealMarks(deal) {
  const { one, live, breakeven } = deal;
  const marks = [
    live == null ? null : [live * 1.1, 'ação 10% acima'],
    live == null ? null : [live, 'ação onde está'],
    [one.strike, 'no strike'],
    [breakeven, 'no zero a zero'],
    live == null ? null : [live * 0.9, 'ação 10% abaixo'],
    live == null ? null : [live * 0.8, 'ação 20% abaixo'],
  ].filter(Boolean);
  const seen = new Set();
  return marks
    .filter(([price]) => price > 0 && !seen.has(price.toFixed(2)) && seen.add(price.toFixed(2)))
    .sort((a, b) => b[0] - a[0]);
}

/*
 * The result against the share's price at expiry, sampled along the range that matters:
 * from a fifth below whichever of strike, break-even and today's price is lowest, to a
 * fifth above the highest. Below the strike the line is a slope and above it a flat, and
 * the point where it crosses zero is the break-even the tiles name.
 */
function payoffPoints(deal) {
  const { one, payoff, breakeven, live } = deal;
  const low = Math.max(0.01, Math.min(breakeven, one.strike, live ?? one.strike) * 0.8);
  const high = Math.max(one.strike, live ?? one.strike) * 1.2;
  const steps = 60;
  const points = [];
  for (let step = 0; step <= steps; step += 1) {
    const spot = low + ((high - low) * step) / steps;
    const value = payoff(spot);
    points.push({
      x: spot,
      y: value,
      html: `<b>${money(value)}</b><span>com a ação a ${plain(spot)} no vencimento</span>`,
    });
  }
  return { points, low, high };
}

function payoffChart(deal) {
  const { points, low, high } = payoffPoints(deal);
  const values = points.map((point) => point.y);
  return `
    <div class="chart-wrap">
      <canvas id="payoffChart" height="188"></canvas>
      <div class="chart-tip" id="payoffTip" hidden></div>
    </div>
    <p class="pane__note">Eixo horizontal: a ação de ${plain(low)} a ${plain(high)} no
      vencimento. Resultado entre ${money(Math.min(...values))} e ${money(Math.max(...values))}.</p>`;
}

/* Drawn after the markup lands: a canvas has no width until it is in the page. */
function paintPayoff(deal) {
  const { one, breakeven, live } = deal;
  const { points } = payoffPoints(deal);
  const rules = [
    { x: one.strike, label: `strike ${plain(one.strike)}`, tone: 'mid' },
    { x: breakeven, label: `zero a zero ${plain(breakeven)}`, tone: 'accent' },
    ...(live == null ? [] : [{ x: live, label: `hoje ${plain(live)}`, tone: 'flat' }]),
  ];
  chartJob('payoff', () => drawCurve($('#payoffChart'), points, {
    tip: $('#payoffTip'), zero: true, signFill: true, rules, formatX: plain,
  }));
}

function dealTiles(deal) {
  const { one, sold, net, capital, breakeven, ret, annual, live, chance } = deal;
  return [
    [sold ? 'Prêmio líquido' : 'Custo da compra', money(Math.abs(net)),
      `${deal.lots.toLocaleString('pt-BR')} ${deal.lots === 1 ? 'lote' : 'lotes'} · ${
        plain(deal.premium)} por ação${deal.fees ? ` · ${money(deal.fees)} de custos` : ''}`],
    [sold ? 'Capital imobilizado' : 'Risco máximo', money(sold ? capital : Math.abs(net)),
      sold ? `strike ${plain(one.strike)} × ${deal.qty} ações` : 'o prêmio pago, e nada além dele'],
    ['Retorno sobre o capital', ret == null ? dash : percent(ret * 100),
      annual == null ? 'sem prazo para anualizar' : `${percent(annual * 100)} na régua anual`],
    ['Zero a zero', plain(breakeven),
      live == null ? 'sem cotação da ação' : `${plainSigned((breakeven / live - 1) * 100)} contra ${plain(live)}`],
    ['Prazo', `${one.days} du`, `vence em ${dayLabel(one.expiry)}`],
    [sold ? 'Chance de exercício' : 'Chance de terminar valendo',
      chance == null ? dash : pct(chance),
      chance == null ? 'sem delta' : `delta ${ratio(chance)}, pelo modelo`],
  ];
}

function renderCalcOut() {
  const deal = dealOf();
  if (!deal) {
    $('#calcOut').innerHTML = `
      <div class="blank">
        <h1>Escolha uma série</h1>
        <p>${ui.under
    ? 'Pegue a série no seletor acima e confira o prêmio: o cálculo sai dele e da quantidade.'
    : 'Siga um ativo para ter séries a simular.'}</p>
      </div>`;
    return;
  }

  const { one, sold, net, payoff, live } = deal;
  const dated = eventsBefore(ui.under, one.expiry);
  const marks = dealMarks(deal).map(([price, label]) => {
    const value = payoff(price);
    return `
      <tr>
        <td class="n">${plain(price)}</td>
        <td>${label}${live == null ? '' : ` <span class="void">${plainSigned((price / live - 1) * 100)}</span>`}</td>
        <td class="n ${value > 0 ? 'delta--up' : value < 0 ? 'delta--down' : ''}">${money(value)}</td>
        <td>${price < one.strike
    ? (sold ? `exercido: compra ${deal.qty} ações a ${plain(one.strike)}` : 'a put vale, você exerce')
    : (sold ? 'a put vira pó, o prêmio fica' : 'a put vira pó, o prêmio se perde')}</td>
      </tr>`;
  }).join('');

  $('#calcOut').innerHTML = `
    <div class="tiles">${dealTiles(deal).map(tile).join('')}</div>

    <div class="panes">
      <section class="pane pane--wide">
        <h4>Resultado no vencimento</h4>
        ${payoffChart(deal)}
      </section>
      <section class="pane">
        <h4>O que acontece</h4>
        <ul class="notes">
          <li>${sold
    ? `Você recebe ${money(Math.abs(net))} hoje. Enquanto ${one.ticker.slice(0, 5)} ficar acima de ${
      plain(one.strike)} no vencimento, esse é o resultado inteiro.`
    : `Você paga ${money(Math.abs(net))} hoje. Abaixo de ${plain(one.strike)} a put passa a valer, e
       abaixo de ${plain(deal.breakeven)} o resultado vira positivo.`}</li>
          <li>${sold
    ? `Abaixo de ${plain(one.strike)} você compra ${deal.qty} ${deal.qty === 1 ? 'ação' : 'ações'} a
       ${plain(one.strike)}, o que sai por ${money(deal.capital)}; com o prêmio, a ação entra a
       ${plain(deal.breakeven)}.`
    : 'Acima do strike a perda é o prêmio pago, e só ele.'}</li>
          <li>${sold
    ? `A perda cresce real a real abaixo de ${plain(deal.breakeven)}: com a ação a zero, ${
      money(payoff(0))}.`
    : `O ganho cresce real a real abaixo de ${plain(deal.breakeven)}: com a ação a zero, ${
      money(payoff(0))}.`}</li>
          <li>${one.quoted
    ? 'O prêmio sugerido é o meio entre compra e venda no fechamento.'
    : 'O prêmio sugerido é um último negócio, sem as duas pontas no livro: confira antes de mandar ordem.'}</li>
          ${dated.map((event) => `<li>${EVENT_KINDS[event.kind].say(ui.under, event)
  } Um vencimento anterior à data evita esse pedaço.</li>`).join('')}
        </ul>
      </section>
    </div>

    <div class="sheet">
      <table>
        <thead>
          <tr>
            <th scope="col" class="n">Ação a</th>
            <th scope="col">Cenário</th>
            <th scope="col" class="n">Resultado</th>
            <th scope="col">O que acontece</th>
          </tr>
        </thead>
        <tbody>${marks}</tbody>
      </table>
    </div>

    <p class="pane__note">
      Tudo aqui é o resultado <b>no vencimento</b>: antes dele o prêmio da série oscila com o
      preço da ação e com a volatilidade, e encerrar a operação mais cedo paga o que o livro
      estiver pedindo naquele momento. Custos de corretagem e impostos entram só pelo campo
      Custos.
    </p>`;
  paintPayoff(deal);
}

function renderCalc(book) {
  const series = book?.series ?? [];
  if (!series.some((one) => one.ticker === ui.calc.series)) {
    ui.calc.series = series[0]?.ticker ?? '';
    ui.calc.premium = null;
  }

  const groups = {};
  series.forEach((one) => { (groups[one.expiry] ??= []).push(one); });
  $('#calcSeries').innerHTML = Object.keys(groups).sort().map((expiry) => `
    <optgroup label="${dayLabel(expiry)} · ${groups[expiry][0].days} du">
      ${groups[expiry]
    .slice()
    .sort((a, b) => b.strike - a.strike)
    .map((one) => `<option value="${one.ticker}"${one.ticker === ui.calc.series ? ' selected' : ''}>${
      one.ticker} · strike ${plain(one.strike)}${
      one.delta == null ? '' : ` · Δ ${ratio(Math.abs(one.delta))}`}${
      one.premium == null ? '' : ` · ${plain(one.premium)}`}</option>`)
    .join('')}
    </optgroup>`).join('');

  [...$('#calcSide').children]
    .forEach((button) => button.classList.toggle('is-on', button.dataset.side === ui.calc.side));
  if (!$('#calcAt').value) $('#calcAt').value = today();
  /* The premium field is only written when it has nothing of the user's in it. */
  const one = seriesOf(ui.under, ui.calc.series);
  if (ui.calc.premium == null && one?.premium != null) $('#calcPremium').value = one.premium.toFixed(2);

  $('#period').textContent = ui.under ? `${ui.under} · simulação` : '';
  /* The strip reads the expiry of the series in the seletor, not the board's own. */
  if (book && book.series.length) paintOptionSummary(book, one?.expiry ?? book.expiries[0]);
  else $('#optionSummary').innerHTML = '';
  renderCalcOut();
}

/* -------- the share, while the session runs */

/*
 * A position open is priced from whatever is closest to the market. Best is the series
 * itself, quoted by a MetaTrader 5 terminal through mt5feed.py. Without one, the chain is
 * a single file a day, so the series is modelled instead: the volatility the session's
 * premium implied, put back into the model at the price the share is trading at now. The
 * second is an estimate and every surface says so; the first is a price.
 */
const LIVE_TICK = 60000;
let liveTimer = null;

async function loadLive(tickers) {
  if (!tickers.length) return;
  try {
    const response = await fetch(`api/live?tickers=${tickers.join(',')}`);
    if (!response.ok) return;
    spots = { at: Date.now(), data: { ...spots.data, ...(await response.json()) } };
  } catch (error) {
    /* No live price is the session's close, which is what the board reads anyway. */
  }
}

/* Series are replaced, never merged: one that stopped being quoted must stop showing. */
async function loadMarks(series) {
  if (!series.length) return;
  try {
    const response = await fetch(`api/marks?series=${series.join(',')}`);
    if (!response.ok) return;
    const payload = await response.json();
    seriesQuotes = { at: Date.now(), data: payload.marks ?? {}, feed: payload.feed ?? null };
  } catch (error) {
    /* No terminal is the ordinary case, and the model covers it. */
  }
}

const openSeries = () => [...new Set(optionTrades.filter((t) => t.exit == null).map((t) => t.series))];

/*
 * The operations are the server's, not the tab's: the watcher has to keep reading them
 * with the browser closed, so data/trades.json is the record and this screen is a view of
 * it. localStorage stays as a mirror, for a page opened without serve.py behind it, and
 * whatever it still holds from before the ledger moved is handed over once, on first load.
 */
let deskOnline = false;

function takeDesk(payload) {
  if (!payload || !Array.isArray(payload.trades)) return false;
  const { trades, alerts: set, ...rest } = payload;
  optionTrades = trades;
  alerts = { on: !!set?.on,
    trigger: Number(set?.trigger) || ALERT_DEFAULTS.trigger,
    ceiling: Number(set?.ceiling) || ALERT_DEFAULTS.ceiling };
  alertState = { ...rest, ...alerts };
  deskOnline = true;
  write(STORE.optionTrades, optionTrades);
  write(STORE.optionAlerts, alerts);
  return true;
}

/* A server that is not there is not an error: the page keeps its own copy and says so. */
function deskOffline() {
  deskOnline = false;
  alertState = null;
  return false;
}

async function readDesk() {
  try {
    const response = await fetch('api/trades');
    return response.ok ? takeDesk(await response.json()) : deskOffline();
  } catch (error) {
    return deskOffline();
  }
}

async function deskDo(body) {
  try {
    const response = await fetch('api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.ok ? takeDesk(await response.json()) : deskOffline();
  } catch (error) {
    return deskOffline();
  }
}

/* The first read is also the handover: anything this browser still holds alone goes up. */
async function loadDesk() {
  const mine = optionTrades;
  if (!await readDesk()) return;
  const known = new Set(optionTrades.map((one) => one.id));
  const orphans = mine.filter((one) => !known.has(one.id));
  if (orphans.length) await deskDo({ op: 'import', trades: orphans });
}

async function refreshLive() {
  await Promise.all([loadLive(openTickers()), loadMarks(openSeries())]);
  /* The ledger is read back every tick: the watcher may have fired since the last one. */
  await readDesk();
  paintDots();
  if (ui.optView === 'book') renderOptionBook();
}

/*
 * The poll runs only while this view is the one being read and the tab is in front: a
 * minute is the shortest the price endpoint answers anything new in anyway.
 */
function scheduleLive() {
  clearTimeout(liveTimer);
  if (ui.optView !== 'book' || document.hidden || !openTickers().length) return;
  liveTimer = setTimeout(refreshLive, LIVE_TICK);
}

const spotOf = (ticker) => spots.data[ticker]?.price ?? bookOf(ticker)?.live ?? null;

/* -------- what is open, and when to leave it */

/*
 * When to close a sold put, in the order the answers matter: a threat first, then a
 * position that has already paid, then the ones that only need watching. Each rule reads
 * the position and says why in the same words the screen shows.
 */
const EXIT_RULES = {
  sell: [
    { verdict: 'Encerrar ou rolar', tone: 'bad',
      when: (p) => p.delta != null && p.delta >= 0.45,
      why: 'O delta passou de 0,45: a série chegou perto do dinheiro e o exercício deixou de ser improvável. Recomprar agora custa caro, e esperar costuma custar mais.' },
    { verdict: 'Rever a posição', tone: 'bad',
      when: (p) => p.result != null && p.opened > 0 && p.result <= -2 * p.opened,
      why: 'A perda aberta já é o dobro do prêmio recebido. O cenário que justificou a venda mudou, e o prêmio não volta a cobrir isso.' },
    { verdict: 'Rolar', tone: 'mid',
      when: (p) => p.left <= 5 && p.delta != null && p.delta >= 0.15,
      why: 'A poucos dias úteis do vencimento o delta vira degrau: uma queda pequena da ação muda muito o resultado, e o prêmio que sobra não paga esse risco.' },
    { verdict: 'Deixar vencer', tone: 'good',
      when: (p) => p.left <= 3 && p.delta != null && p.delta <= 0.05,
      why: 'Faltam poucos dias e o strike está longe. Recomprar só gastaria corretagem para encerrar algo que tende a virar pó sozinho.' },
    { verdict: 'Encerrar', tone: 'good',
      when: (p) => p.captured != null && p.captured >= 0.8 && p.spent < 0.8,
      why: 'Já capturou 80% ou mais do prêmio e ainda sobra prazo. O que resta a ganhar é pouco perto do risco que continua aberto até o vencimento.' },
    { verdict: 'Atenção', tone: 'mid',
      when: (p) => p.live != null && p.live < p.entry,
      why: 'A ação está abaixo da entrada. Sendo exercido agora, a posição em ação nasce no prejuízo — o que só é aceitável se o preço for um que você queria pagar.' },
    { verdict: 'Deixar correr', tone: 'good',
      when: () => true,
      why: 'Delta baixo, prêmio ainda por capturar e prazo pela frente. Nada aqui pede ação: o tempo passando é o que trabalha a favor.' },
  ],
  buy: [
    { verdict: 'Realizar', tone: 'good',
      when: (p) => p.captured != null && p.captured >= 1,
      why: 'A put já dobrou de valor. Realizar trava o ganho antes que o tempo o devolva.' },
    { verdict: 'Encerrar', tone: 'bad',
      when: (p) => p.left <= 5 && p.delta != null && p.delta <= 0.15,
      why: 'Perto do vencimento e longe do dinheiro: o que sobra de prêmio é quase todo tempo, e tempo é o que acaba primeiro.' },
    { verdict: 'Rever a posição', tone: 'bad',
      when: (p) => p.captured != null && p.captured <= -0.5,
      why: 'Metade do prêmio pago já se foi. Ou a tese mudou, ou o prazo era curto demais para ela.' },
    { verdict: 'Deixar correr', tone: 'good',
      when: () => true,
      why: 'A proteção segue de pé e ainda há prazo. Put comprada perde valor todo dia, então o prazo é o que há para vigiar.' },
  ],
};

const verdictOf = (position) => EXIT_RULES[position.side].find((rule) => rule.when(position));

/*
 * A recorded trade against the series as it stands now. A closed trade reads the same
 * way, with the exit premium the user typed standing in for today's price.
 */
function positionOf(trade) {
  const one = seriesOf(trade.ticker, trade.series);
  const book = bookOf(trade.ticker);
  const open = trade.exit == null;
  const sold = trade.side === 'sell';
  const rate = book?.rate ?? 0;

  /* A price of the minute is what makes this live; the session's close only looks it. */
  const quote = spots.data[trade.ticker];
  const fresh = quote?.price ?? null;
  const spot = fresh ?? book?.live ?? null;
  const total = workdays(trade.at, trade.expiry);
  const left = open ? (one?.days ?? workdays(today(), trade.expiry)) : 0;
  const time = left / YEAR;

  /*
   * Three prices, in the order they deserve to be believed: the series as a terminal is
   * quoting it right now, the series as the share prices it right now — the volatility the
   * session's premium implied, put back into the model at the price of this minute — and
   * the premium the session closed at. Only the middle one is an estimate.
   */
  const feed = open ? seriesQuotes.data[trade.series] : null;
  const quoted = feed && !feed.stale && feed.price > 0 ? feed.price : null;
  const mark = open && fresh && one?.vol ? putPrice(fresh, trade.strike, rate, one.vol, time) : null;
  const closed = one?.premium ?? null;
  const now = open ? (quoted ?? mark ?? closed) : trade.exit;
  /* A quoted series carries its own volatility, which beats the one the close implied. */
  const vol = (quoted && fresh ? impliedVol(quoted, fresh, trade.strike, rate, time) : null)
    ?? one?.vol ?? null;
  /* What the premium did in your favour: down for a sale, up for a purchase. */
  const moved = now == null ? null : (sold ? trade.premium - now : now - trade.premium);
  const opened = trade.premium * trade.qty;
  const fees = trade.fees ?? 0;

  const position = {
    ...trade,
    open,
    one,
    now,
    mark,
    closed,
    quoted: quoted != null,
    feed,
    estimated: quoted == null && mark != null,
    moved,
    opened,
    fees,
    result: moved == null ? null : moved * trade.qty - fees,
    captured: moved == null || !trade.premium ? null : moved / trade.premium,
    total,
    left,
    spent: total > 0 ? Math.min(1, (total - left) / total) : 1,
    delta: open && fresh && vol
      ? Math.abs(putDelta(fresh, trade.strike, rate, vol, time))
      : (one?.delta == null ? null : Math.abs(one.delta)),
    live: spot,
    dayMove: quote?.close ? quote.price / quote.close - 1 : null,
    since: trade.spot ? spot / trade.spot - 1 : null,
    entry: trade.strike - trade.premium,
    capital: trade.strike * trade.qty,
  };
  position.verdict = open ? verdictOf(position) : null;
  return position;
}

/*
 * The four moments the watcher messages about, in the order they are worth reading. They
 * are different events and the old single note could not tell them apart: earning the
 * premium and losing twice it both used to read as "aviso enviado".
 */
const ALERT_KINDS = [
  ['gain', 'good', (shot) => `Bateu ${pct(shot.captured)} do prêmio: dá para recomprar e encerrar.`],
  ['loss', 'bad', (shot) => `Correu ${pct(Math.abs(shot.captured))} do prêmio contra.`],
  ['delta', 'mid', (shot) => `Delta passou de ${ratio(Math.abs(shot.delta))} — o risco de exercício subiu o bastante para valer rolar para outro strike.`],
  ['strike', 'mid', (shot, position) => `A ação tocou o strike de ${plain(position.strike)} (estava em ${
    plain(shot.spot)}).`],
];

const sideName = (side) => (side === 'sell' ? 'Venda' : 'Compra');

function positionCard(position) {
  const { verdict } = position;
  const fired = alertState?.fired?.[position.id] ?? null;
  const dated = eventsBefore(position.ticker, position.expiry);
  const tiles = [
    ['Resultado aberto', position.result == null ? dash : money(position.result),
      position.captured == null ? 'série sem preço hoje'
        : `${pct(Math.max(0, Math.min(1, position.captured)))} do prêmio ${
          position.side === 'sell' ? 'capturado' : 'ganho'} · ${
          position.quoted ? 'à cotação da série'
            : (position.estimated ? 'ao preço de agora' : 'ao fechamento')}`],
    ['Ação agora', position.live == null ? dash : money(position.live),
      position.dayMove == null
        ? `strike ${plain(position.strike)}`
        : `${plainSigned(position.dayMove * 100)} no dia${position.since == null ? ''
          : ` · ${plainSigned(position.since * 100)} desde a abertura`}`],
    ['Série agora', position.now == null ? dash : plain(position.now),
      position.quoted
        ? `${position.feed.bid && position.feed.ask
          ? `livro ${plain(position.feed.bid)} / ${plain(position.feed.ask)}`
          : 'último negócio no terminal'} · recomprar custa ${money(position.now * position.qty)}`
        : (position.estimated
          ? `estimada com a ação a ${plain(position.live)}${position.closed == null ? ''
            : ` · fechou a ${plain(position.closed)}`}`
          : (position.now == null ? 'não negociou no pregão'
            : `recomprar custa ${money(position.now * position.qty)}`))],
    ['Prêmio de entrada', plain(position.premium),
      `${position.qty} ações · ${money(position.opened)}${position.fees ? ` · ${money(position.fees)} de custos` : ''}`],
    ['Delta', position.delta == null ? dash : ratio(position.delta),
      position.live == null ? 'sem cotação'
        : `ação a ${plain(position.live)} · strike ${plain(position.strike)}`],
    ['Prazo', `${position.left} du`,
      position.total > 0 ? `${pct(position.spent)} do caminho andado · vence ${dayLabel(position.expiry)}`
        : `vence ${dayLabel(position.expiry)}`],
    ['Entrada se exercida', plain(position.entry),
      position.live == null ? 'sem cotação'
        : `${plainSigned((position.entry / position.live - 1) * 100)} contra o preço de agora`],
  ];

  /* Three things can be worth saying about one position, and none of them implies the
     others: what to do about it, that a balance sheet falls inside its life, and that
     the watcher already messaged about it. */
  const notes = [];
  if (verdict) notes.push([verdict.tone, verdict.why]);
  dated.forEach((event) => notes.push(['bad', EVENT_KINDS[event.kind].say(position.ticker, event)]));
  ALERT_KINDS.forEach(([kind, tone, say]) => {
    const shot = fired?.[kind];
    if (!shot) return;
    notes.push([shot.ok ? tone : 'bad', `${say(shot, position)} Aviso ${
      shot.ok ? 'enviado' : 'disparado'} em ${clock(shot.at)}.${
      shot.ok ? '' : ` O envio falhou: ${shot.error ?? 'sem canal configurado'}.`}`]);
  });

  return `
    <article class="card" data-position="${position.id}">
      <div class="card__head">
        <span class="card__ticker">${position.series}</span>
        <span class="tag">${sideName(position.side)}</span>
        ${verdict ? `<span class="chip chip--${verdict.tone}">${verdict.verdict}</span>` : ''}
      </div>
      <p class="card__name">${position.ticker} · strike ${plain(position.strike)} · aberta em ${
  dayLabel(position.at)}</p>
      <div class="tiles tiles--tight">${tiles.map(tile).join('')}</div>
      ${notes.length ? `<ul class="flags">${notes
    .map(([tone, why]) => `<li class="flag flag--${tone}"><span>${why}</span></li>`)
    .join('')}</ul>` : ''}
      <div class="tweak">
        <label>Prêmio de saída
          <input type="number" class="cost" data-exit="${position.id}" min="0" step="0.01"
                 placeholder="aberta" value="${position.exit ?? ''}">
        </label>
        <button type="button" class="shed" data-drop="${position.id}" title="Apagar esta operação">×</button>
      </div>
    </article>`;
}

const closedRow = (position) => `
  <tr>
    <td class="ticker">${position.series}</td>
    <td>${sideName(position.side)}</td>
    <td class="n">${position.qty}</td>
    <td class="n">${plain(position.premium)}</td>
    <td class="n">${plain(position.exit)}</td>
    <td class="n ${position.result > 0 ? 'delta--up' : position.result < 0 ? 'delta--down' : ''}">${
  money(position.result)}</td>
    <td>${dayLabel(position.at)}</td>
    <td>${dayLabel(position.expiry)}</td>
  </tr>`;

/* Epoch seconds, as a clock reads them: the watcher answers in them. */
const clock = (at) => new Date(at * 1000)
  .toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/*
 * What the watcher on the server is doing, said before it has anything to say. The
 * operations live in this browser and the watcher holds no copy of its own, so it only
 * knows what this page last told it — which is why the bar reports what it answered.
 */
function paintAlertBar() {
  $('#alertOn').checked = alerts.on;
  if (document.activeElement !== $('#alertAt')) $('#alertAt').value = Math.round(alerts.trigger * 100);
  if (document.activeElement !== $('#alertCeil')) $('#alertCeil').value = alerts.ceiling.toFixed(2);

  if (!alertState) {
    $('#alertNote').textContent = 'o vigia não respondeu: as operações ficam só neste navegador.';
    return;
  }
  if (!alerts.on) {
    $('#alertNote').textContent = 'desligado — nada é enviado.';
    return;
  }
  const channel = alertState.channel
    ? `por ${alertState.channel}`
    : 'sem notify.json: a mensagem fica no terminal do servidor';
  const feed = alertState.feed === 'mt5' ? 'série cotada pelo MT5' : 'série estimada pelo modelo';
  $('#alertNote').textContent = `${channel} · ${alertState.watching} em vigia · ${feed}${
    alertState.checked ? ` · última leitura ${clock(alertState.checked)}` : ''} · o vigia segue
    com o navegador fechado`;
}

function renderOptionBook() {
  $('#period').textContent = `${optionTrades.length} ${
    optionTrades.length === 1 ? 'operação registrada' : 'operações registradas'}`;
  paintAlertBar();
  scheduleLive();

  if (!optionTrades.length) {
    $('#optionSummary').innerHTML = '';
    $('#optBookOut').innerHTML = `
      <div class="blank">
        <h1>Nenhuma operação registrada</h1>
        <p>Monte a operação na <b>Calculadora</b> e use <b>Registrar operação</b>. A partir daí
          esta tela acompanha a série dia a dia e diz quando sair dela.</p>
      </div>`;
    return;
  }

  const positions = optionTrades.map(positionOf);
  const open = positions.filter((p) => p.open);
  const closed = positions.filter((p) => !p.open).sort((a, b) => b.at.localeCompare(a.at));
  const sum = (list, read) => list.reduce((total, item) => total + (read(item) ?? 0), 0);
  const running = sum(open, (p) => p.result);
  const booked = sum(closed, (p) => p.result);
  const tied = sum(open.filter((p) => p.side === 'sell'), (p) => p.capital);
  const acting = open.filter((p) => p.verdict && p.verdict.tone !== 'good');

  $('#optionSummary').innerHTML = [
    ['Em aberto', String(open.length),
      open.length ? `${sum(open, (p) => (p.side === 'sell' ? p.opened : -p.opened)) >= 0 ? 'recebidos' : 'pagos'} ${
        money(Math.abs(sum(open, (p) => (p.side === 'sell' ? p.opened : -p.opened))))} de prêmio` : 'nada aberto'],
    ['Resultado aberto', money(running),
      open.some((p) => p.quoted) ? 'se encerrasse tudo à cotação das séries'
        : (open.some((p) => p.estimated) ? 'se encerrasse tudo ao preço estimado de agora'
          : 'se encerrasse tudo ao preço do pregão')],
    ['Capital imobilizado', money(tied), 'strikes das puts vendidas em aberto'],
    ['Já realizado', money(booked), `${closed.length} ${closed.length === 1 ? 'encerrada' : 'encerradas'}`],
    ['Pedindo ação', String(acting.length),
      acting.length ? acting.map((p) => p.series).join(', ') : 'nenhuma posição em alerta'],
  ]
    .map(([term, value, note]) => `<div><dt>${term}</dt><dd>${value}<span>${note}</span></dd></div>`)
    .join('');

  $('#optBookOut').innerHTML = `
    ${open.length ? `
      <h2 class="cards__title">Em aberto <span>ordenadas pelo que vence antes</span></h2>
      <div class="cards">${open
    .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.series.localeCompare(b.series))
    .map(positionCard)
    .join('')}</div>` : ''}
    ${closed.length ? `
      <h2 class="cards__title">Encerradas <span>resultado já realizado</span></h2>
      <div class="sheet">
        <table>
          <thead>
            <tr>
              <th scope="col">Série</th>
              <th scope="col">Lado</th>
              <th scope="col" class="n">Qtd.</th>
              <th scope="col" class="n">Entrada</th>
              <th scope="col" class="n">Saída</th>
              <th scope="col" class="n">Resultado</th>
              <th scope="col">Aberta</th>
              <th scope="col">Vence</th>
            </tr>
          </thead>
          <tbody>${closed.map(closedRow).join('')}</tbody>
        </table>
      </div>` : ''}
    <p class="pane__note">
      As operações ficam salvas em <code>data/trades.json</code>, no servidor, e o vigia
      as acompanha mesmo com esta aba fechada. O preço da ação é o de agora e se
      atualiza a cada minuto enquanto esta aba estiver aberta; o da série é uma estimativa,
      feita com a volatilidade que o prêmio do último pregão implicou e o preço da ação
      deste minuto — a B3 só publica o livro de opções depois do fechamento. Preencher
      <b>prêmio de saída</b> encerra a operação e move o resultado para realizado; apagar
      remove o registro sem deixar histórico.
    </p>`;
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

/* Only the screens that read documents take one dropped on them. */
if ($('#drop')) {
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
}

/* ---- the option screen ---- */

const remember = () => { write(STORE.watch, watch); };

on('#unders', 'click', (event) => {
  const shed = event.target.dataset.shed;
  if (shed) {
    watch = watch.filter((ticker) => ticker !== shed);
    remember();
    render();
    return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  ui.under = button.dataset.under;
  render();
});

/* A ticker nobody follows yet has no series cached, so following one goes and asks. */
on('#addUnder', 'change', (event) => {
  const ticker = event.target.value.trim().toUpperCase();
  event.target.value = '';
  if (!/^[A-Z]{4}\d{1,2}$/.test(ticker) || watch.includes(ticker)) return;
  watch = [...watch, ticker];
  remember();
  ui.under = ticker;
  render();
  priceAll(true);
});

on('#expiry', 'change', (event) => { ui.expiry = event.target.value; render(); });

on('#calcSeries', 'change', (event) => {
  ui.calc.series = event.target.value;
  ui.calc.premium = null;
  const one = seriesOf(ui.under, ui.calc.series);
  $('#calcPremium').value = one?.premium != null ? one.premium.toFixed(2) : '';
  renderCalcOut();
});

on('#calcSide', 'click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.calc.side = button.dataset.side;
  [...event.currentTarget.children].forEach((b) => b.classList.toggle('is-on', b === button));
  renderCalcOut();
});

/* The form is written once and only its result is repainted, so typing is never cut off. */
on('#calcQty', 'input', (event) => { ui.calc.qty = Number(event.target.value) || 0; renderCalcOut(); });
on('#calcFees', 'input', (event) => { ui.calc.fees = Number(event.target.value) || 0; renderCalcOut(); });
on('#calcPremium', 'input', (event) => {
  const value = Number(event.target.value);
  ui.calc.premium = value > 0 ? value : null;
  renderCalcOut();
});

on('#calcKeep', 'click', () => {
  const deal = dealOf();
  if (!deal) { say('Escolha uma série e um prêmio antes de registrar', 4000); return; }
  const trade = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    ticker: ui.under,
    series: deal.one.ticker,
    side: ui.calc.side,
    qty: deal.qty,
    premium: deal.premium,
    fees: deal.fees,
    strike: deal.one.strike,
    expiry: deal.one.expiry,
    at: $('#calcAt').value || today(),
    spot: deal.live,
    /* Sent along so the watcher can price the series without re-implying it every minute. */
    vol: deal.one.vol ?? null,
    exit: null,
  };
  optionTrades = [...optionTrades, trade];
  write(STORE.optionTrades, optionTrades);
  ui.optView = 'book';
  render();
  say(`${deal.one.ticker} registrada`, 4000);
  deskDo({ op: 'save', trade }).then(render);
});

/* An exit premium typed in closes the operation; emptying it opens it again. */
on('#optBook', 'change', (event) => {
  const id = event.target.dataset.exit;
  if (!id) return;
  const trade = optionTrades.find((one) => one.id === id);
  if (!trade) return;
  const value = Number(event.target.value);
  trade.exit = event.target.value.trim() !== '' && value >= 0 ? value : null;
  write(STORE.optionTrades, optionTrades);
  render();
  deskDo({ op: 'save', trade }).then(render);
});

on('#optBook', 'click', (event) => {
  const id = event.target.dataset.drop;
  if (!id) return;
  optionTrades = optionTrades.filter((one) => one.id !== id);
  write(STORE.optionTrades, optionTrades);
  render();
  deskDo({ op: 'drop', id }).then(render);
});

on('#optViews', 'click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.optView = button.dataset.optview;
  render();
  /* Entering the book asks for a price straight away rather than waiting out a tick. */
  if (ui.optView === 'book') refreshLive();
});

on('#alertOn', 'change', (event) => {
  alerts.on = event.target.checked;
  write(STORE.optionAlerts, alerts);
  deskDo({ op: 'alerts', ...alerts })
    .then(() => { paintAlertBar(); paintDots(); });
  say(alerts.on ? 'Vigia ligado' : 'Vigia desligado', 3000);
});

/* Typed in, so they are read on change: a repaint mid-keystroke would eat the digits. */
on('#alertAt', 'change', (event) => {
  const share = Number(event.target.value) / 100;
  alerts.trigger = share > 0 ? share : ALERT_DEFAULTS.trigger;
  write(STORE.optionAlerts, alerts);
  deskDo({ op: 'alerts', ...alerts })
    .then(() => { paintAlertBar(); paintDots(); });
});

on('#alertCeil', 'change', (event) => {
  const size = Math.abs(Number(event.target.value));
  alerts.ceiling = size > 0 && size < 1 ? size : ALERT_DEFAULTS.ceiling;
  write(STORE.optionAlerts, alerts);
  deskDo({ op: 'alerts', ...alerts })
    .then(() => { paintAlertBar(); paintDots(); });
});

/* A tab in the background is not being read, and a poll it cannot show is wasted. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(liveTimer);
  else if (ui.optView === 'book') refreshLive();
});

on('#bands', 'click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  ui.band = button.dataset.band;
  render();
});

on('#liquid', 'change', (event) => { ui.liquid = event.target.checked; render(); });
on('#optSort', 'change', (event) => { ui.optSort = event.target.value; render(); });

/* Only what the current screen shows is fetched: the crypto ledger has no use for a
   fund filing, and the statements have none for a spot price. */
function priceAll(force) {
  if (PAGE === 'crypto') return loadCoins(force);
  if (PAGE === 'options') {
    return Promise.all([loadQuotes(force, chainTickers()), loadOptions(force),
      loadStocks(chainTickers()), loadIvRank(force)])
      /* The ledger comes down first: what is open decides what has to be priced. */
      .then(loadDesk)
      .then(() => Promise.all([loadLive(openTickers()), loadMarks(openSeries())]))
      .then(render);
  }
  return Promise.all([loadQuotes(force), loadFunds(), loadStocks()]);
}

render();
priceAll().then(paintDots);
/* The watcher is the server's, so its light is worth showing on every screen. */
if (PAGE !== 'options') readDesk().then(paintDots);
if (PAGE === 'report') Promise.all([loadSold(), loadTypes()]).then(render);
if (PAGE !== 'options') ingestFolder().then(() => priceAll());
