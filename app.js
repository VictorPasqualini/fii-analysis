/*
 * Reads brokerage statements (PDF) in the browser and reports income per ticker.
 * No upload, no backend: pdf.js runs locally and results live in localStorage.
 */
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const STORE = { entries: 'proventos.entries', prices: 'proventos.prices', sources: 'proventos.sources' };

const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

let entries = read(STORE.entries, []);
let prices = read(STORE.prices, {});
let sources = read(STORE.sources, []);
const ui = { kind: 'fii', query: '', sort: 'total', expanded: new Set() };

/* -------------------------------------------------- parsing */

/* One rule per kind of statement line. New broker or new wording: add a rule. */
const RULES = [
  { match: /RENDIMENTOS?\s+DE\s+CLIENTES/i, kind: 'Rendimento' },
  { match: /DIVIDENDOS?\s+DE\s+CLIENTES/i, kind: 'Dividendo' },
  { match: /JUROS\s+S\/\s*CAPITAL/i, kind: 'JCP' },
  { match: /PROVENTOS?/i, kind: 'Provento' },
];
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
  const found = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    const columns = LINE.exec(line);
    if (!columns) continue;

    const [, , movedAt, body] = columns;
    const rule = RULES.find((r) => r.match.test(body));
    if (!rule) continue;

    const amounts = [...body.matchAll(MONEY)].map((m) => (m[1] === '-' ? -1 : 1) * toNumber(m[2]));
    const ticker = TICKER.exec(body);
    if (!amounts.length || !ticker) continue;

    /* Statement columns end with "value balance"; single value means no balance. */
    const value = amounts.length >= 2 ? amounts[amounts.length - 2] : amounts[0];
    const balance = amounts.length >= 2 ? amounts[amounts.length - 1] : null;
    if (value <= 0) continue;

    const shares = SHARES.exec(body);
    found.push({
      date: toISO(movedAt),
      ticker: ticker[1],
      shares: shares ? Number(shares[1].replace(/\./g, '')) : null,
      value,
      balance,
      kind: rule.kind,
    });
  }
  return found;
}

/* -------------------------------------------------- ingestion */

const fingerprint = (e) => [e.date, e.kind, e.ticker, e.shares, e.value, e.balance].join('|');

async function ingest(name, data) {
  const known = new Set(entries.map(fingerprint));
  const parsed = parseLines(await pdfToLines(data));
  const fresh = parsed.filter((e) => !known.has(fingerprint(e)));

  entries = entries.concat(fresh).sort((a, b) => a.date.localeCompare(b.date));
  sources = sources.filter((s) => s.name !== name).concat({ name, count: parsed.length });
  write(STORE.entries, entries);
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

/* -------------------------------------------------- model */

const monthOf = (date) => date.slice(0, 7);
const monthsBetween = (a, b) => {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (ay - by) * 12 + (am - bm);
};

function summarise() {
  const months = [...new Set(entries.map((e) => monthOf(e.date)))].sort();
  const current = months[months.length - 1];

  const grouped = new Map();
  for (const entry of entries) {
    if (!grouped.has(entry.ticker)) grouped.set(entry.ticker, []);
    grouped.get(entry.ticker).push(entry);
  }

  const assets = [...grouped].map(([ticker, own]) => {
    const byMonth = new Map();
    for (const entry of own) {
      const month = monthOf(entry.date);
      const bucket = byMonth.get(month) ?? { month, value: 0, shares: null };
      bucket.value += entry.value;
      if (entry.shares != null) bucket.shares = Math.max(bucket.shares ?? 0, entry.shares);
      byMonth.set(month, bucket);
    }

    const history = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
    /* Some lines omit the share count; carry the nearest known position. */
    let carried = null;
    for (const month of history) {
      if (month.shares == null) month.shares = carried;
      else carried = month.shares;
    }
    for (let i = history.length - 2; i >= 0; i--) {
      if (history[i].shares == null) history[i].shares = history[i + 1].shares;
    }
    history.forEach((m) => { m.perShare = m.shares ? m.value / m.shares : null; });

    const price = prices[ticker] ?? null;
    const paid = history.filter((m) => m.perShare != null);
    const avgPerShare = paid.length ? paid.reduce((sum, m) => sum + m.perShare, 0) / paid.length : null;
    const last = history[history.length - 1];
    const gap = monthsBetween(current, last.month);
    history.forEach((m) => { m.yield = price && m.perShare ? (m.perShare / price) * 100 : null; });

    return {
      ticker,
      history,
      price,
      class: /11$/.test(ticker) ? 'fii' : 'acao',
      shares: last.shares,
      total: history.reduce((sum, m) => sum + m.value, 0),
      average: history.reduce((sum, m) => sum + m.value, 0) / history.length,
      perShare: last.perShare,
      avgPerShare,
      yield: last.yield,
      avgYield: price && avgPerShare ? (avgPerShare / price) * 100 : null,
      paidMonths: history.length,
      lastMonth: last.month,
      state: gap <= 1 ? 'ok' : gap === 2 ? 'late' : 'stop',
      gap,
    };
  });

  return { assets, months, current };
}

/* -------------------------------------------------- formatting */

const MONTH_NAMES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const money = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const perShare = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const percent = (v) => `${v.toFixed(2).replace('.', ',')}%`;
const monthLabel = (m) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
const dash = '<span class="void">—</span>';
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const STATE_LABEL = { ok: 'Em dia', late: 'Atrasado', stop: 'Interrompido' };
const STATE_CLASS = { ok: 'mark--ok', late: 'mark--late', stop: 'mark--stop' };

function sparkline(history) {
  const peak = Math.max(...history.map((m) => m.value));
  const bars = history
    .map((m, i) => {
      const height = Math.max(2, Math.round((m.value / peak) * 16));
      return `<rect x="${i * 6}" y="${16 - height}" width="4" height="${height}" rx="1"><title>${monthLabel(m.month)}: ${money(m.value)}</title></rect>`;
    })
    .join('');
  return `<svg class="spark" width="${history.length * 6}" height="16" aria-hidden="true">${bars}</svg>`;
}

/* -------------------------------------------------- rendering */

const $ = (selector) => document.querySelector(selector);
let hintTimer;

function say(message, clearAfter) {
  clearTimeout(hintTimer);
  $('#status').textContent = message;
  if (clearAfter) hintTimer = setTimeout(() => { $('#status').textContent = ''; }, clearAfter);
}

const SORTERS = {
  total: (a, b) => b.total - a.total,
  dy: (a, b) => (b.yield ?? -1) - (a.yield ?? -1),
  dyAvg: (a, b) => (b.avgYield ?? -1) - (a.avgYield ?? -1),
  status: (a, b) => b.gap - a.gap || b.total - a.total,
  ticker: (a, b) => a.ticker.localeCompare(b.ticker),
};

function renderSummary(assets, months, current) {
  const total = assets.reduce((sum, a) => sum + a.total, 0);
  const inMonth = assets.reduce((sum, a) => sum + (a.history.find((m) => m.month === current)?.value ?? 0), 0);
  const average = total / months.length;
  const position = assets.reduce((sum, a) => sum + (a.price && a.shares ? a.price * a.shares : 0), 0);
  const alerts = assets.filter((a) => a.state !== 'ok').length;
  const drift = average ? ((inMonth / average) - 1) * 100 : 0;

  const cells = [
    ['Recebido', money(total), `${months.length} ${months.length > 1 ? 'meses' : 'mês'}`],
    ['Média mensal', money(average), `${assets.length} ativos`],
    [monthLabel(current), money(inMonth), `${drift >= 0 ? '+' : '−'}${Math.abs(drift).toFixed(1).replace('.', ',')}% vs. média`],
    ['Yield do mês', position ? percent((inMonth / position) * 100) : '—',
      position ? `posição ${money(position)}` : 'informe os preços'],
    ['Yield ao ano', position ? percent(((average * 12) / position) * 100) : '—', 'sobre a média'],
    ['Alertas', String(alerts), alerts ? 'sem pagamento recente' : 'todos em dia'],
  ];

  $('#summary').innerHTML = cells
    .map(([term, value, note]) => `<div><dt>${term}</dt><dd>${value}<span>${note}</span></dd></div>`)
    .join('');
}

function renderDetail(asset) {
  const position = asset.price && asset.shares ? asset.price * asset.shares : null;
  const facts = [
    `Posição <b>${asset.shares ?? '—'} cotas</b>${position ? ` · <b>${money(position)}</b>` : ''}`,
    `Média mensal <b>${money(asset.average)}</b>`,
    asset.avgYield ? `Yield ao ano <b>${percent(asset.avgYield * 12)}</b>` : null,
    position ? `Retorno da posição em <b>${Math.round(position / asset.average)} meses</b>` : null,
    `Último pagamento <b>${monthLabel(asset.lastMonth)}</b>`,
  ].filter(Boolean);

  const rows = asset.history
    .slice()
    .reverse()
    .map((m) => `
      <tr>
        <td>${monthLabel(m.month)}</td>
        <td class="n">${money(m.value)}</td>
        <td class="n">${m.shares ?? '—'}</td>
        <td class="n">${m.perShare != null ? `R$ ${perShare(m.perShare)}` : dash}</td>
        <td class="n">${m.yield != null ? percent(m.yield) : dash}</td>
      </tr>`)
    .join('');

  return `
    <tr class="detail">
      <td colspan="11">
        <div class="detail__box">
          <div class="detail__head">${facts.map((f) => `<span>${f}</span>`).join('')}</div>
          <table>
            <thead>
              <tr>
                <th scope="col">Mês</th>
                <th scope="col" class="n">Recebido</th>
                <th scope="col" class="n">Cotas</th>
                <th scope="col" class="n">Por cota</th>
                <th scope="col" class="n">Yield</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </td>
    </tr>`;
}

function renderRows(assets) {
  $('#rows').innerHTML = assets
    .map((a) => {
      const open = ui.expanded.has(a.ticker);
      const row = `
        <tr class="row" tabindex="0" role="button" aria-expanded="${open}" data-ticker="${a.ticker}">
          <td class="ticker">${a.ticker}</td>
          <td>${sparkline(a.history)}</td>
          <td class="n">${a.shares ?? dash}</td>
          <td class="n"><input class="price" type="number" min="0" step="0.01" inputmode="decimal"
              aria-label="Preço de ${a.ticker}" value="${a.price ?? ''}" data-price="${a.ticker}"></td>
          <td class="n">${a.perShare != null ? `R$ ${perShare(a.perShare)}` : dash}</td>
          <td class="n">${a.yield != null ? percent(a.yield) : dash}</td>
          <td class="n">${a.avgYield != null ? percent(a.avgYield) : dash}</td>
          <td class="n">${money(a.total)}</td>
          <td class="n">${a.paidMonths}</td>
          <td>${monthLabel(a.lastMonth)}</td>
          <td><span class="mark ${STATE_CLASS[a.state]}">${STATE_LABEL[a.state]}</span></td>
        </tr>`;
      return open ? row + renderDetail(a) : row;
    })
    .join('');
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
    .sort(SORTERS[ui.sort]);

  renderSummary(visible, months, current);
  renderRows(visible);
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

$('#reset').addEventListener('click', () => {
  if (!confirm('Apagar os lançamentos e preços salvos neste navegador?')) return;
  entries = [];
  sources = [];
  write(STORE.entries, entries);
  write(STORE.sources, sources);
  render();
});

$('#rows').addEventListener('click', (event) => {
  if (event.target.matches('.price')) return;
  const row = event.target.closest('.row');
  if (row) toggle(row.dataset.ticker);
});

$('#rows').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('.row');
  if (!row) return;
  event.preventDefault();
  toggle(row.dataset.ticker);
});

$('#rows').addEventListener('change', (event) => {
  const ticker = event.target.dataset.price;
  if (!ticker) return;
  const value = Number(event.target.value);
  if (value > 0) prices[ticker] = value;
  else delete prices[ticker];
  write(STORE.prices, prices);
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
ingestFolder();
