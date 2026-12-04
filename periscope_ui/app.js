// Periscope browser UI. Talks to periscope.py; the view state lives on the
// server so that the command line (and an AI agent) can drive it too.
'use strict';

const ROW = 22;
const RULER = 36;
const $ = (id) => document.getElementById(id);

const S = {
  meta: null,
  all: [],             // [[name, width]] every signal in the dump
  width: new Map(),    // name -> width
  dims: new Map(),     // name -> declared packed dimensions from the source ("" once asked and unknown)
  state: null,         // last state from the server
  rows: [],            // [{name, radix, w}] shown rows; a divider / blank row is {name: '@div:N', div, label}
  view: [0, 1],
  cursor: null,
  marker: null,
  selected: new Set(),
  anchor: null,        // last clicked row index for shift ranges
  data: null,          // last /api/wave answer
  seq: 0,
  vals: {},            // value at cursor per name
  client: Math.random().toString(36).slice(2),
  scope: null,         // tree scope shown in the signal list
  pick: new Set(),     // chosen entries in the signal list
  listOpen: new Set(), // entries of the signal list unfolded into their elements / bits
  drag: null,
  colors: null,
  hits: [],            // clickable debug marks drawn last frame: {kind, index, x0, y0, x1, y1}
  arrowFrom: null,     // {signal, t} while placing an arrow from the context menu
  mouse: null,         // last mouse position on the canvas, for the arrow being placed
};

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async function api(path, body) {
  const act = actStart(actLabel(path, body));
  try {
    const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const r = await fetch(path, opt);
    const j = await r.json();
    if (!r.ok) { const e = new Error(j.error || ('HTTP ' + r.status)); e.data = j; throw e; }
    return j;
  } finally { actEnd(act); }
}

// -- what the viewer is waiting for, in the status bar ----------------------
// Every request that may take a while (a huge dump over ssh) is named here;
// the oldest one still unanswered shows with its seconds, so that a quiet
// moment can be told from a stuck one.
const ACT = { items: new Map(), seq: 0, timer: null };
function actLabel(path, body) {
  const [p, qs] = path.split('?');
  const q = new URLSearchParams(qs || '');
  const scope = q.get('scope') || q.get('path') || '';
  switch (p) {
    case '/api/signals': return 'downloading the signal list';
    case '/api/scope': return `listing the scopes and signals of ${scope || 'the top'}`;
    case '/api/tree': return `loading the hierarchy below ${scope || 'the top'}`;
    case '/api/widths': return `signal widths (${((body && body.names) || []).length})`;
    case '/api/names': return `searching names for ${q.get('pattern') || ''}`;
    case '/api/src/where': return `finding the source of ${scope}`;
    case '/api/src/view': return `reading the source of ${q.get('file') || scope}`;
    case '/api/src/trace': return `tracing ${q.get('name') || ''} in ${scope}`;
    case '/api/diagram': return `building the diagram of ${scope || 'the top'}`;
    case '/api/meta': return 'reading the dump summary';
    case '/api/values': return 'values at the cursor';
    case '/api/edges': return 'clock edges in view';
    case '/api/next_edge': return `next edge of ${(body && body.signal) || ''}`;
    case '/api/cmd': return `applying ${(body && body.op) || 'a command'}`;
    default: return null;  // polls and the Open dialog have their own messages
  }
}
function actStart(label) {
  if (!label) return 0;
  const id = ++ACT.seq;
  ACT.items.set(id, { label, t0: Date.now() });
  if (!ACT.timer) ACT.timer = setInterval(renderAct, 250);
  return id;
}
function actEnd(id) { if (id) ACT.items.delete(id); renderAct(); }
function fmtSecs(ms) { const s = ms / 1000; return s < 10 ? s.toFixed(1) + ' s' : s < 60 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s'; }
function renderAct() {
  const el = $('st-act');
  const now = Date.now();
  const waits = [...ACT.items.values()].filter((a) => now - a.t0 > 250);  // a quick answer does not flash
  const tiles = T.inflight.size;
  const tilesWait = tiles && [...T.pending.values()].some((p) => now - p.t0 > 250);
  if (!waits.length && !tilesWait) {
    el.hidden = true;
    if (!ACT.items.size && !tiles && ACT.timer) { clearInterval(ACT.timer); ACT.timer = null; }
    return;
  }
  let text;
  if (waits.length) {
    const a = waits[0];
    text = `${a.label} (${fmtSecs(now - a.t0)})` + (waits.length > 1 ? ` · +${waits.length - 1} more` : '') + (tiles ? ` · ${tiles} tiles` : '');
  } else {
    const t0 = Math.min(...[...T.pending.values()].map((p) => p.t0));
    text = `fetching waveform data for the rows on screen (${tiles} tiles left, ${fmtSecs(now - t0)})`;
  }
  el.hidden = false;
  el.textContent = '⟳ ' + text;
}

function cmd(op, args) {
  return api('/api/cmd', { op, args: args || {}, source: 'ui', client: S.client })
    .then((r) => r.result)
    .catch((e) => { toast(e.message); return null; });
}

let viewTimer = null;
function pushView() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => cmd('view', { t0: S.view[0], t1: S.view[1] }), 250);
}
function pushRows() {
  cmd('set_signals', { signals: S.rows.map((r) => (r.div ? { name: r.name, div: r.div, label: r.label } : { name: r.name, radix: r.radix })) });
}
// a row of the signal list that is a divider line or an empty row, not a signal
const isDiv = (r) => !!(r && r.div);
const sigRows = () => S.rows.filter((r) => !r.div);
function pushSelect() { cmd('select', { signals: [...S.selected] }); }

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (ev) => applyState(JSON.parse(ev.data)));
  es.addEventListener('reload', (ev) => {
    S.meta = JSON.parse(ev.data);
    T.cache.clear(); T.inflight.clear(); S.edges = null;
    loadSignals().then(() => { requestData(); fetchValues(); watchIndex(); });
    toast('Dump reloaded from disk');
  });
  es.addEventListener('reopen', () => location.reload());
  es.onopen = () => setPill('st-conn', 'connected', 'ok');
  es.onerror = () => setPill('st-conn', 'disconnected, retrying…', 'bad');
}

let firstState = true;
function applyState(st) {
  const own = st.last && st.last.client === S.client;
  const prevGen = S.state ? S.state.gen : st.gen;
  S.state = st;
  if (!own || firstState) {
    S.rows = st.signals.map((s) => (s.div ? { name: s.name, div: s.div, label: s.label || '' } : { name: s.name, radix: s.radix, w: S.width.get(s.name) || 1 }));
    // a row whose width is not known here yet (a slice row base[hi:lo], a name from a search)
    const unknown = S.rows.filter((r) => !r.div && !S.width.has(r.name)).map((r) => r.name);
    if (unknown.length && S.meta) {
      ensureWidths(unknown).then(() => { for (const r of S.rows) r.w = S.width.get(r.name) || 1; renderRows(); });
    }
    S.view = [st.view[0], st.view[1]];
    S.cursor = st.cursor;
    S.marker = st.marker;
    S.selected = new Set(st.selected);
    renderRows();
    fetchValues();
  }
  firstState = false;
  if (st.gen !== prevGen) { T.cache.clear(); S.edges = null; }
  if (S.meta && st.clock !== S.meta.clock) api('/api/meta').then((m) => { S.meta = m; S.edges = null; draw(); });
  if (st.last && !own && st.last.source !== 'ui') {
    const el = $('st-last');
    el.textContent = `${st.last.source}: ${st.last.op}`;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 2500);
  }
  renderNote();
  renderStatus();
  if (typeof followSource === 'function') followSource(st);
  if (typeof followLabels === 'function') followLabels(st);
  requestData();
  draw();
}

async function loadSignals() {
  S.meta = await api('/api/meta');
  const got = await api('/api/signals');
  // a dump with millions of signals keeps its names on the server's index:
  // the tree then opens one scope at a time, the list's filter searches there
  S.lazy = !Array.isArray(got);
  S.all = S.lazy ? [] : got;
  S.allSet = S.lazy ? null : new Set(S.all.map(([n]) => n));
  S.width = new Map(S.all);
  if (S.lazy) await ensureWidths(S.rows.map((r) => r.name));
  for (const r of S.rows) r.w = S.width.get(r.name) || 1;
  if (S.lazy) await buildTreeLazy(); else buildTree();
  $('st-dump').textContent = `${S.meta.dump}  ·  ${S.meta.signals.toLocaleString()} signals${S.lazy ? ' (indexed)' : ''}  ·  ${S.meta.timescale}`;
  const base = S.meta.dump.split(/[\\/]/).pop();
  document.title = 'Periscope · ' + base;
  $('title').textContent = base;
}

// ---------------------------------------------------------------------------
// Tiles: wave data is fetched just in time, only for the rows and the time
// range on screen. A tile of level L holds TB buckets of 2^L time units; the
// level is picked so that a bucket is about one pixel. Zoomed out, a tile is
// a summary (dense stretches with a change count and, for 1-bit signals, the
// share of 1s); zoomed in, it is the exact list of changes. A tile without
// dense stretches is exact, and any deeper zoom inside it reuses it with no
// transfer. While a tile is on its way, the coarser tile above it (already
// cached, since one usually zooms in from it) stands in.
// ---------------------------------------------------------------------------

const T = {
  cache: new Map(),   // key -> decoded tile, in LRU order
  inflight: new Set(),
  pending: new Map(), // request id -> {L, want, ctrl}: the fetches under way, to drop those no longer useful
  reqId: 0,
  bytes: 0,           // bytes received for tiles (compressed, as sent)
  reqs: 0,
  missing: 0,         // tile slots drawn from a stand-in or not at all
  LIMIT: 30000,
};
const TB = () => (S.meta && S.meta.tile_buckets) || 1024;
const gen = () => (S.state ? S.state.gen : S.meta ? S.meta.gen : 0);
const tkey = (name, L, k) => gen() + '|' + name + '|' + L + '|' + k;
const tspan = (L) => TB() * Math.pow(2, L);
function levelFor(span, W) { return Math.max(0, Math.floor(Math.log2(Math.max(1, span / W)))); }
function maxLevel() { return S.meta ? Math.max(0, Math.ceil(Math.log2(Math.max(1, (S.meta.end + 1) / TB())))) : 0; }

function cacheGet(key, touch) {
  const v = T.cache.get(key);
  if (v && touch) { T.cache.delete(key); T.cache.set(key, v); }
  return v;
}
function cachePut(key, v) {
  T.cache.set(key, v);
  while (T.cache.size > T.LIMIT) T.cache.delete(T.cache.keys().next().value);
}

function decodeTile(raw, L, k) {
  const ts = k * tspan(L);
  const t = new Float64Array(raw.t.length);
  let acc = ts;
  for (let i = 0; i < raw.t.length; i++) { acc += raw.t[i]; t[i] = acc; }
  return { L, k, ts, te: ts + tspan(L), v0: raw.v0, t, v: raw.v, d: raw.d.map(([a, b, n, h]) => [a + ts, b + ts, n, h]), exact: !!raw.x };
}

// The tile to draw slot (L, k) from: its own, or an exact ancestor (both
// "fine"), else the nearest coarser ancestor as a stand-in.
function sourceFor(name, L, k) {
  const own = cacheGet(tkey(name, L, k), true);
  if (own) return { tile: own, fine: true };
  let coarse = null;
  const top = maxLevel();
  for (let up = L + 1; up <= top; up++) {
    const t = cacheGet(tkey(name, up, Math.floor(k / Math.pow(2, up - L))));
    if (!t) continue;
    if (t.exact) return { tile: t, fine: true };
    if (!coarse) coarse = t;
  }
  return coarse ? { tile: coarse, fine: false } : null;
}

function visibleRows() {
  const H = $('wavebox').clientHeight, top = $('lists').scrollTop;
  const first = Math.max(0, Math.floor(top / ROW) - 2);
  const last = Math.min(S.rows.length - 1, Math.ceil((top + H) / ROW) + 2);
  return S.rows.slice(first, last + 1).filter((r) => !r.div);
}

function slots() {
  const W = canvasW(), [v0, v1] = S.view;
  const L = levelFor(v1 - v0, W), TS = tspan(L);
  const kmax = S.meta ? Math.floor(S.meta.end / TS) : 0;
  return { L, TS, k0: Math.max(0, Math.floor(v0 / TS)), k1: Math.max(0, Math.min(kmax, Math.floor(v1 / TS))), kmax };
}

let ensureTimer = null;
function requestData() {
  clearTimeout(ensureTimer);
  ensureTimer = setTimeout(ensureTiles, 50);
  draw();
}

// A fetch whose rows were removed (or scrolled away), or whose zoom level or
// time span is no longer the one on screen, is dropped: aborted here and
// cancelled on the server, which otherwise would still read it from the dump,
// one request after another, before anything that is actually wanted.
function dropStaleFetches(L, k0, k1, rows) {
  const names = new Set(rows.map((r) => r.name));
  const gone = [];
  for (const [id, p] of T.pending) {
    const useful = p.L === L && Object.entries(p.want).some(([nm, ks]) => names.has(nm) && ks.some((k) => k >= k0 - 1 && k <= k1 + 1));
    if (useful) continue;
    p.ctrl.abort();
    gone.push(id);
  }
  if (gone.length) fetch('/api/tiles/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ req: gone }) }).catch(() => {});
}

function ensureTiles() {
  if (!S.meta) return;
  const { L, k0, k1, kmax } = slots();
  const rows = visibleRows();
  dropStaleFetches(L, k0, k1, rows);
  const want = {};
  let n = 0;
  // the visible slots first, then one slot of margin each side for panning
  const ks = [];
  for (let k = k0; k <= k1; k++) ks.push(k);
  if (k0 > 0) ks.push(k0 - 1);
  if (k1 < kmax) ks.push(k1 + 1);
  for (const r of rows) {
    for (const k of ks) {
      const key = tkey(r.name, L, k);
      if (T.inflight.has(key)) continue;
      const src = sourceFor(r.name, L, k);
      if (src && src.fine) continue;
      (want[r.name] = want[r.name] || []).push(k);
      T.inflight.add(key);
      n++;
    }
  }
  if (!n) return;
  // a few rows per request so the first rows arrive early
  const names = Object.keys(want);
  for (let i = 0; i < names.length; i += 12) {
    const part = {};
    for (const nm of names.slice(i, i + 12)) part[nm] = want[nm];
    fetchTiles(L, part);
  }
}

async function fetchTiles(L, want) {
  const g = gen();
  const id = ++T.reqId;
  const ctrl = new AbortController();
  T.pending.set(id, { L, want, ctrl, t0: Date.now() });
  T.reqs++;
  renderNet();
  if (!ACT.timer) ACT.timer = setInterval(renderAct, 250);
  try {
    const r = await fetch('/api/tiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ L, want, req: id }), signal: ctrl.signal });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    T.bytes += +(r.headers.get('Content-Length') || 0);
    if (j.gen === g) {
      for (const [name, tiles] of Object.entries(j.tiles)) {
        for (const [k, raw] of Object.entries(tiles)) cachePut(tkey(name, L, +k), decodeTile(raw, L, +k));
      }
    }
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
  finally {
    T.pending.delete(id);
    for (const [name, ks] of Object.entries(want)) for (const k of ks) T.inflight.delete(g + '|' + name + '|' + L + '|' + k);
    renderNet();
    refreshTraffic();
    draw();
  }
}

function valueIn(tile, a) {
  const t = tile.t;
  let lo = 0, hi = t.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (t[m] <= a) { k = m; lo = m + 1; } else hi = m - 1; }
  return k < 0 ? tile.v0 : tile.v[k];
}

// The points and dense stretches of one row over the visible slots,
// stitched from whichever tile serves each slot.
function rowData(name, sl) {
  const pts = [], dense = [];
  let stand = 0;
  const push = (t, v) => { if (!pts.length || pts[pts.length - 1][1] !== v) pts.push([t, v]); };
  for (let k = sl.k0; k <= sl.k1; k++) {
    const a = k * sl.TS, b = a + sl.TS;
    const src = sourceFor(name, sl.L, k);
    if (!src) { push(a, '?'); stand++; continue; }
    if (!src.fine) stand++;
    const tile = src.tile;
    push(a, valueIn(tile, a));
    const t = tile.t;
    let lo = 0, hi = t.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] <= a) lo = m + 1; else hi = m; }
    // tile points are real changes, or openers of dense stretches whose value
    // may repeat the one before: keep them all
    for (let i = lo; i < t.length && t[i] < b; i++) pts.push([t[i], tile.v[i]]);
    for (const d of tile.d) if (d[1] >= a && d[0] < b) dense.push([Math.max(a, d[0]), Math.min(b, d[1]), d[2], d[3]]);
  }
  return { pts, dense, t1: (sl.k1 + 1) * sl.TS, stand };
}

// cycle numbers: computed locally for a regular clock, else fetched per view
function clockInfo() { return S.meta && S.meta.clockinfo; }
let edgeReq = null;
function edgesInView() {
  const ci = clockInfo();
  if (!ci) return null;
  const [v0, v1] = S.view;
  if (ci.regular) {
    const c0 = Math.max(0, Math.ceil((v0 - ci.first) / ci.period));
    const c1 = Math.min(ci.count - 1, Math.floor((v1 - ci.first) / ci.period));
    if (c1 - c0 > 4000) return { edge0: c0, edges: null, period: ci.period };
    const edges = [];
    for (let c = c0; c <= c1; c++) edges.push(ci.first + c * ci.period);
    return { edge0: c0, edges, period: ci.period };
  }
  const e = S.edges;
  if (e && e.t0 <= v0 && e.t1 >= v1 && e.gen === gen()) return e;
  if (!edgeReq) {
    const span = v1 - v0, t0 = v0 - span, t1 = v1 + span, g = gen();
    edgeReq = api('/api/edges', { t0, t1 }).then((r) => {
      S.edges = { ...r, t0, t1, gen: g, period: r.edges && r.edges.length > 1 ? (r.edges[r.edges.length - 1] - r.edges[0]) / (r.edges.length - 1) : null };
      edgeReq = null; draw();
    }).catch(() => { edgeReq = null; });
  }
  return e && e.gen === gen() ? e : null;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let k = 0;
  while (n >= 1024 && k < u.length - 1) { n /= 1024; k++; }
  return k ? n.toFixed(n < 10 ? 2 : 1) + ' ' + u[k] : n + ' B';
}
// How little of the dump has been read: what the wave server sent (over ssh
// for a remote dump) against the dump's size. Asked for after data arrives,
// and now and then for what an agent's queries read.
let TRAFFIC = null, trafficTimer = null;
function refreshTraffic() {
  clearTimeout(trafficTimer);
  trafficTimer = setTimeout(async () => {
    try { TRAFFIC = await api('/api/traffic'); } catch (e) { return; }
    renderNet();
  }, 300);
}
setInterval(() => { if (!document.hidden && S.meta) refreshTraffic(); }, 5000);
function renderNet() {
  const el = $('st-net');
  const tiles = `${T.cache.size} tiles cached` + (T.inflight.size ? ` · loading ${T.inflight.size}` : '');
  const tr = TRAFFIC;
  if (!tr || !tr.lazy) {
    el.textContent = `↓ ${fmtBytes(T.bytes)} · ${T.reqs} req · ${tiles}`;
    return;
  }
  const n = tr.remote && tr.wire != null ? tr.wire : tr.rx;
  const pct = tr.dump_size ? 100 * n / tr.dump_size : 0;
  const share = tr.dump_size ? ` (${pct < 0.001 ? '<0.001' : pct < 1 ? pct.toPrecision(2) : pct.toFixed(1)}%)` : '';
  el.textContent = (tr.remote ? `ssh ↓ ~${fmtBytes(n)}` : `read ${fmtBytes(n)}`) + ` of ${fmtBytes(tr.dump_size)} dump${share} · ${tr.requests} req · ${tiles}`;
  el.title = (tr.remote
    ? `Over ssh from ${tr.host}: about ${fmtBytes(n)} on the wire (${fmtBytes(tr.rx)} before ssh's compression; ` +
      `the wire figure is estimated with the same zlib), in ${tr.requests} requests. The ${fmtBytes(tr.dump_size)} dump stays on the server.`
    : `The wave reader returned ${fmtBytes(n)} in ${tr.requests} requests from a ${fmtBytes(tr.dump_size)} dump read in place.`) +
    `\nTo this browser: ${fmtBytes(T.bytes)} of tiles in ${T.reqs} requests.`;
}

let valTimer = null;
function fetchValues() {
  clearTimeout(valTimer);
  valTimer = setTimeout(async () => {
    if (S.cursor == null || !sigRows().length) { S.vals = {}; renderValues(); return; }
    try {
      const r = await api('/api/values', { signals: sigRows().map((x) => x.name), t: S.cursor });
      S.vals = r.values;
      S.cursorCycle = r.cycle;
    } catch (e) { S.vals = {}; }
    renderValues();
    renderReadout();
    refreshTraffic();
    if (SRC.open) srcAnnot();
  }, 30);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function fmtVal(bits, w, radix) {
  if (bits == null) return '';
  if (w === 1) return bits;
  if (/[xz]/.test(bits)) {
    if (/^x+$/.test(bits)) return 'x';
    if (/^z+$/.test(bits)) return 'z';
    if (radix === 'bin') return bits;
    let out = '';
    for (let i = bits.length; i > 0; i -= 4) {
      const nib = bits.slice(Math.max(0, i - 4), i);
      out = (/x/.test(nib) ? 'x' : /z/.test(nib) ? 'z' : parseInt(nib, 2).toString(16)) + out;
    }
    return out;
  }
  const n = BigInt('0b' + bits);
  switch (radix) {
    case 'dec': return n.toString();
    case 'sdec': return (bits[0] === '1' ? n - (1n << BigInt(w)) : n).toString();
    case 'bin': return bits;
    case 'oct': return n.toString(8);
    default: return n.toString(16).padStart(Math.ceil(w / 4), '0');
  }
}

// tile values: '0' '1' 'x' 'z' for 1-bit; hex, 'x', 'z' or '~bits' for buses
function encIsX(v) { return v === 'x' || (v[0] === '~' && v.includes('x')); }
function encIsZ(v) { return v === 'z' || (v[0] === '~' && !v.includes('x') && v.includes('z')); }
function fmtEnc(v, w, radix) {
  if (w === 1 || v === 'x' || v === 'z' || v === '?') return v;
  if (v[0] === '~') return fmtVal(v.slice(1), w, radix);
  const n = BigInt('0x' + v);
  switch (radix) {
    case 'dec': return n.toString();
    case 'sdec': return ((n >> BigInt(w - 1)) & 1n ? n - (1n << BigInt(w)) : n).toString();
    case 'bin': return n.toString(2).padStart(w, '0');
    case 'oct': return n.toString(8);
    default: return n.toString(16).padStart(Math.ceil(w / 4), '0');
  }
}

function unitOf() { return S.meta ? S.meta.timescale.replace(/^1(?=[a-z])/, '') : ''; }
function fmtT(t) {
  if (t == null) return '-';
  const v = Number.isInteger(t) ? t : Math.round(t * 10) / 10;
  return v.toLocaleString('en-US') + ' ' + unitOf();
}
function cycleAt(t) {
  const ci = clockInfo();
  if (!ci || t == null || t < ci.first) return null;
  if (ci.regular) return Math.min(ci.count - 1, Math.floor((t - ci.first) / ci.period));
  const e = S.edges;
  if (!e || !e.edges || t < e.t0 || t > e.t1) return null;
  let lo = 0, hi = e.edges.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (e.edges[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
  return k < 0 ? null : e.edge0 + k;
}

// ---------------------------------------------------------------------------
// Rows (names and values)
// ---------------------------------------------------------------------------

function splitName(n) {
  const i = n.lastIndexOf('.');
  return i < 0 ? ['', n] : [n.slice(0, i + 1), n.slice(i + 1)];
}

function renderRows() {
  const names = $('names');
  names.textContent = '';
  ensureDims(S.rows.filter((r) => !r.div && r.w > 1).map((r) => { const sl = sliceOf(r.name); return sl ? sl.base : r.name; }));
  if (!S.rows.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.innerHTML = 'No signals yet.<br>Pick a scope on the left and double-click signals, or drag them here.<br>From a shell: <code>periscope.py add \'*valid*\'</code>';
    names.appendChild(e);
  }
  S.rows.forEach((r, i) => {
    const d = document.createElement('div');
    d.className = 'r' + (S.selected.has(r.name) ? ' on' : '');
    d.draggable = true;
    d.dataset.i = i;
    if (r.div) {
      d.classList.add('div', r.div === 'blank' ? 'blank' : 'line');
      if (r.div !== 'blank' && r.label) { const l = document.createElement('span'); l.className = 'dl'; l.textContent = r.label; d.append(l); }
      d.title = r.div === 'blank' ? 'blank row' : 'divider' + (r.label ? ': ' + r.label : '') + '  (double-click to rename)';
      names.appendChild(d);
      return;
    }
    const sl = sliceOf(r.name);
    const sp1 = document.createElement('span'); sp1.className = 'sc'; sp1.textContent = '';
    if (r.w > 1) {
      // split a bus into the elements of its declared shape, or its bits; again to fold them back
      const open = rowChildren(r).length > 0;
      const x = document.createElement('span'); x.className = 'xp' + (open ? ' open' : ''); x.textContent = open ? '▾' : '▸';
      x.title = open ? 'fold the elements back into this row' : 'split into elements (or bits) as rows below';
      x.onclick = (e) => { e.stopPropagation(); toggleSlices(r); };
      d.append(x);
    } else if (sl) {
      const x = document.createElement('span'); x.className = 'xp'; x.textContent = ' ';
      d.append(x);
    }
    const sp2 = document.createElement('span'); sp2.textContent = sliceLabel(r.name);
    if (sl) d.classList.add('slice');
    d.append(sp1, sp2);
    const rg = sliceRange(r.name, r.w);
    if (rg) { const g = document.createElement('span'); g.className = 'rg'; g.textContent = rg; d.append(g); }
    d.title = (sl ? `bits [${sl.hi}:${sl.lo}] of ${sl.base}` : r.name + rg + (r.w > 1 ? '  (' + rangeTitle(r.name, r.w) + ')' : '')) + '  ·  ' + r.radix;
    names.appendChild(d);
  });
  renderValues();
  draw();
}

function renderValues() {
  const vals = $('values');
  vals.textContent = '';
  S.rows.forEach((r) => {
    const d = document.createElement('div');
    d.className = 'r' + (S.selected.has(r.name) ? ' on' : '');
    if (r.div) d.classList.add('div');
    d.textContent = S.cursor == null || r.div ? '' : fmtVal(S.vals[r.name], r.w, r.radix);
    vals.appendChild(d);
  });
}

function renderReadout() {
  const cy = (t) => { const c = t === S.cursor && S.cursorCycle != null ? S.cursorCycle : cycleAt(t); return c == null ? '' : `  c${c}`; };
  $('cur').textContent = S.cursor == null ? '-' : fmtT(S.cursor) + cy(S.cursor);
  $('mrk').textContent = S.marker == null ? '-' : fmtT(S.marker) + cy(S.marker);
  if (S.cursor != null && S.marker != null) {
    const a = cycleAt(S.cursor), b = cycleAt(S.marker);
    $('dlt').textContent = fmtT(S.cursor - S.marker) + (a != null && b != null ? `  (${a - b} cyc)` : '');
  } else $('dlt').textContent = '-';
}

function renderNote() {
  const n = S.state && S.state.note;
  $('note').hidden = !n;
  if (n) { $('note-src').textContent = n.source; $('note-text').textContent = n.text; }
}

function renderStatus() {
  const st = S.state;
  if (!st) return;
  if (st.listeners > 0) setPill('st-agent', 'AI listening', 'ai');
  else if (st.inbox_pending > 0) setPill('st-agent', `${st.inbox_pending} message(s) waiting for the AI`, '');
  else setPill('st-agent', 'AI not listening', '');
}

function setPill(id, text, cls) { const e = $(id); e.textContent = text; e.className = 'pill ' + cls; }

// the source index being built shows in the status bar until it is ready
let srcWatch = null;
function watchIndex() {
  if (srcWatch) return;
  const tick = async () => {
    let r;
    try { r = await api('/api/src/status'); } catch (e) { srcWatch = null; return; }
    const st = r.status || '';
    const pill = $('st-src');
    if (r.ready) {
      pill.hidden = true; srcWatch = null;
      if (st && !st.startsWith('not indexed')) toast('source index ready: ' + st);
      S.dims.clear();  // the declared shapes can be asked now
      renderRows(); renderSigList();
      return;
    }
    if (st.startsWith('indexing')) { pill.hidden = false; setPill('st-src', 'source: ' + st, 'busy'); srcWatch = setTimeout(tick, 1500); return; }
    if (st.startsWith('index failed')) { pill.hidden = false; setPill('st-src', 'source: ' + st, 'bad'); pill.title = st; srcWatch = null; return; }
    pill.hidden = true; srcWatch = null;  // not indexed: nothing to wait for
  };
  srcWatch = setTimeout(tick, 300);
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// ---------------------------------------------------------------------------
// Hierarchy tree and signal list (GTKWave's SST)
// ---------------------------------------------------------------------------

let TREE = null;
function buildTree() {
  TREE = { name: '', path: '', kids: new Map(), sigs: [] };
  for (const entry of S.all) {  // [name, width, kind]
    const parts = entry[0].split('.');
    let node = TREE;
    for (let i = 0; i < parts.length - 1; i++) {
      let k = node.kids.get(parts[i]);
      if (!k) { k = { name: parts[i], path: parts.slice(0, i + 1).join('.'), kids: new Map(), sigs: [], open: false }; node.kids.set(parts[i], k); }
      node = k;
    }
    node.sigs.push(entry);
  }
  // open the first levels that have a single child, as GTKWave users expect
  let n = TREE;
  while (n.kids.size === 1 && n.sigs.length === 0) { n = [...n.kids.values()][0]; n.open = true; }
  if (!S.scope) S.scope = n === TREE ? null : n.path;
  renderTree();
  renderSigList();
}

function findNode(path) {
  if (!path) return TREE;
  let n = TREE;
  for (const p of path.split('.')) { n = n.kids.get(p); if (!n) return null; }
  return n;
}

// -- the tree of a dump whose names live on the server's index: a level at a time
async function buildTreeLazy() {
  TREE = { name: '', path: '', kids: new Map(), sigs: [], open: true, loaded: false, count: S.meta.signals };
  await loadLevel(TREE);
  // open the first levels that have a single child, as GTKWave users expect
  let n = TREE;
  while (n.kids.size === 1 && n.sigs.length === 0) { n = [...n.kids.values()][0]; n.open = true; await loadLevel(n); }
  if (!S.scope) S.scope = n === TREE ? null : n.path;
  renderTree();
}
async function loadLevel(node) {
  if (node.loaded) return;
  let d;
  try { d = await api('/api/scope?path=' + encodeURIComponent(node.path)); } catch (e) { toast(e.message); node.loaded = true; return; }
  node.kids = new Map();
  for (const [name, path, count] of d.scopes) node.kids.set(name, { name, path, kids: new Map(), sigs: [], open: false, loaded: false, count });
  node.sigs = d.signals;
  for (const [name, w] of d.signals) S.width.set(name, w);
  node.more = d.more;
  node.loaded = true;
}
// The dump flattens a packed array to one range (logic [1:0][3:0] x shows
// as x[7:0]); the source index knows the declared shape, asked once per name.
async function ensureDims(names) {
  const want = names.filter((n) => !S.dims.has(n));
  if (!want.length) return;
  for (const n of want) S.dims.set(n, '');
  let got;
  try { got = await api('/api/dims', { names: want }); } catch (e) { return; }
  let any = false;
  for (const n in got) { S.dims.set(n, got[n]); any = true; }
  if (any) { renderRows(); renderSigList(); }
}
// the range shown next to a name: the declared shape when it has more than
// one dimension, else the dump's flat range
function rangeOf(name, w) {
  const d = S.dims.get(name);
  if (d && d.includes('][')) return d;
  return w > 1 ? `[${w - 1}:0]` : '';
}
function rangeTitle(name, w) {
  const d = S.dims.get(name);
  return (d ? `declared ${d}` : '') + (w > 1 ? `${d ? ', ' : ''}${w} bits [${w - 1}:0] in the dump` : '');
}

// -- slice rows: the elements of a packed array, or single bits, as rows ------
// A slice is named base[hi:lo] (bits of the dump signal base); what it is
// called depends on the declared shape: x[7:4] of logic [1:0][3:0] x is x[1].
// The signal list splits an entry the same way, to add elements or bits.
const SLICE_RE = /^(.+)\[(\d+):(\d+)\]$/;
function sliceOf(name) {
  const m = SLICE_RE.exec(name);
  if (!m || (S.allSet && S.allSet.has(name)) || !S.width.has(m[1])) return null;  // a dump name of its own
  return { base: m[1], hi: +m[2], lo: +m[3] };
}
// the sizes of the declared dimensions, outermost first ([1:0][3:0] -> [2, 4]);
// one dimension written with a parameter is sized from the flat width
function dimCounts(base, w) {
  const d = S.dims.get(base);
  if (!d) return null;
  const groups = [...d.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
  const nums = groups.map((g) => { const m = /^(\d+):(\d+)$/.exec(g); return m ? [+m[1], +m[2]] : null; });
  const counts = nums.map((m) => (m ? Math.abs(m[0] - m[1]) + 1 : null));
  const unknown = counts.filter((c) => c === null).length;
  const known = counts.reduce((p, c) => p * (c || 1), 1);
  if (unknown > 1 || w % known) return null;
  if (unknown === 1) counts[counts.indexOf(null)] = w / known;
  if (counts.reduce((p, c) => p * c, 1) !== w) return null;
  return { counts, groups: groups.map((g) => '[' + g + ']'), first: nums.map((m) => (m ? m[0] : null)), desc: nums.map((m) => (m ? m[0] >= m[1] : true)) };
}
// where bits [hi:lo] of base sit in its declared shape: the element path
// ("[1]", "[1][3]") when the range is exactly an element, and what is left
function elementPath(base, w, hi, lo) {
  const dc = dimCounts(base, w);
  if (!dc) return null;
  let path = '', top = w - 1, size = w;
  for (let k = 0; k < dc.counts.length; k++) {
    const n = dc.counts[k], es = size / n;
    const p = Math.floor((top - hi) / es);
    const ehi = top - p * es, elo = ehi - es + 1;
    if (lo < elo || hi > ehi) return null;  // across elements
    const index = dc.first[k] === null ? (dc.desc[k] ? n - 1 - p : p) : (dc.desc[k] ? dc.first[k] - p : dc.first[k] + p);
    path += `[${index}]`;
    top = ehi; size = es;
    if (hi === ehi && lo === elo) return { path, left: dc.counts.slice(k + 1), groups: dc.groups.slice(k + 1) };
  }
  return null;
}
function sliceLabel(name) {
  const [, leaf] = splitName(name);
  const sl = sliceOf(name);
  if (!sl) return leaf;
  const [, bleaf] = splitName(sl.base);
  const ep = elementPath(sl.base, S.width.get(sl.base) || 0, sl.hi, sl.lo);
  if (ep) return bleaf + ep.path;
  return bleaf + (sl.hi === sl.lo ? `[${sl.hi}]` : `[${sl.hi}:${sl.lo}]`);
}
function sliceRange(name, w) {
  const sl = sliceOf(name);
  if (!sl) return rangeOf(name, w);
  const ep = elementPath(sl.base, S.width.get(sl.base) || 0, sl.hi, sl.lo);
  if (ep && ep.left.length > 1) return ep.groups.join('');
  return w > 1 ? `[${w - 1}:0]` : '';
}
// what a name splits into: the elements of its next declared dimension,
// else its bits (null when that would be more than 64 rows)
function childSlicesOf(name, w) {
  const sl = sliceOf(name) || { base: name, hi: w - 1, lo: 0 };
  const width = sl.hi - sl.lo + 1;
  if (width < 2) return [];
  const bw = S.width.get(sl.base) || w;
  const ep = sliceOf(name) ? elementPath(sl.base, bw, sl.hi, sl.lo) : { left: (dimCounts(sl.base, bw) || { counts: [] }).counts };
  let n = width;
  if (ep && ep.left.length && ep.left[0] > 1 && ep.left[0] < width && width % ep.left[0] === 0) n = ep.left[0];
  if (n > 64) return null;
  const es = width / n;
  const out = [];
  for (let p = 0; p < n; p++) {
    const hi = sl.hi - p * es;
    out.push({ name: `${sl.base}[${hi}:${hi - es + 1}]`, w: es });
  }
  for (const c of out) S.width.set(c.name, c.w);
  return out;
}
function rowChildren(r) {
  const sl = sliceOf(r.name) || { base: r.name, hi: r.w - 1, lo: 0 };
  return S.rows.filter((x) => {
    const y = sliceOf(x.name);
    return y && x.name !== r.name && y.base === sl.base && y.hi <= sl.hi && y.lo >= sl.lo;
  });
}
async function toggleSlices(r) {
  const kids = rowChildren(r);
  if (kids.length) { await cmd('remove', { signals: kids.map((k) => k.name) }); return; }
  const want = childSlicesOf(r.name, r.w);
  if (want === null) { toast(`${sliceLabel(r.name)} is ${r.w} bits wide and its declared shape is not known: too many rows`); return; }
  if (!want.length) return;
  const idx = S.rows.indexOf(r);
  await cmd('add', { signals: want.map((k) => k.name), radix: r.radix, index: idx + 1 });
}
async function ensureWidths(names) {
  const want = names.filter((n) => !S.width.has(n));
  if (!want.length) return;
  try {
    const got = await api('/api/widths', { names: want });
    for (const n in got) S.width.set(n, got[n][0]);
  } catch (e) { /* unknown names keep a width of 1 */ }
}
function fmtCount(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); }

function renderTree() {
  const box = $('tree');
  box.textContent = '';
  const walk = (node, depth) => {
    for (const k of [...node.kids.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const d = document.createElement('div');
      d.className = 'tnode' + (k.path === S.scope ? ' on' : '');
      d.style.paddingLeft = (6 + depth * 14) + 'px';
      const tw = document.createElement('span'); tw.className = 'tw';
      const mayHaveKids = S.lazy && !k.loaded && k.count > 0;
      tw.textContent = k.kids.size || mayHaveKids ? (k.open ? '▾' : '▸') : '';
      d.append(tw, document.createTextNode(k.name));
      if (S.lazy && k.count) { const c = document.createElement('span'); c.className = 'cnt'; c.textContent = fmtCount(k.count); d.append(c); }
      const toggle = async () => { k.open = !k.open; if (k.open && S.lazy) await loadLevel(k); renderTree(); };
      tw.onclick = (e) => { e.stopPropagation(); toggle(); };
      d.onclick = async () => { S.scope = k.path; S.pick.clear(); if (S.lazy) await loadLevel(k); renderTree(); renderSigList(); };
      d.ondblclick = toggle;
      d.oncontextmenu = (e) => treeMenu(e, k);
      d.title = k.path + '  (right-click: open its module or its instantiation in the source)';
      box.appendChild(d);
      if (k.open) walk(k, depth + 1);
    }
  };
  walk(TREE, 0);
}

// right-click on a hierarchy node: its module in the source, or where the parent instantiates it
async function treeMenu(e, k) {
  e.preventDefault();
  S.scope = k.path; S.pick.clear(); renderTree(); renderSigList();
  let w;
  try { w = await api('/api/src/where?scope=' + encodeURIComponent(k.path)); } catch (err) {
    showMenu(e.clientX, e.clientY, [{ label: 'No source for ' + k.name + ': ' + err.message, fn: () => {} }]);
    return;
  }
  const items = [{ label: `Open module ${w.module}  (${w.file.split('/').pop()}:${w.line})`, fn: () => srcOpen(k.path, w.line, { fileOf: w.file }) }];
  if (w.parent) {
    items.push({ label: `Go to instance ${w.instance} in ${w.parent_module}  (${w.inst_file.split('/').pop()}:${w.inst_line})`,
                 fn: () => srcOpen(w.parent, w.inst_line, { sel: w.instance, fileOf: w.inst_file }) });
  }
  items.push(null, { label: 'Copy path ' + k.path, fn: () => navigator.clipboard && navigator.clipboard.writeText(k.path) });
  showMenu(e.clientX, e.clientY, items);
}

// ---------------------------------------------------------------------------
// Block diagram of a scope: boxes for instances (sized by what they hold),
// their interface bundles, and the connections between them (/api/diagram)
// ---------------------------------------------------------------------------

const DG = { scope: null, data: null, mode: 'diagram', metric: 'signals', tree: null };
const PROTO_COLOR = {
  'AXI4': '#4ea1ff', 'AXI4-Lite': '#7cc0ff', 'AXI4-Stream': '#2fbfa8', 'APB': '#4cb944', 'AHB': '#9bb43a',
  'CHI': '#a86ee8', 'TileLink': '#f0932b', 'Wishbone': '#b5651d', 'Avalon-MM': '#e06ca8',
  'valid/ready': '#7f8fa6', 'req/ack': '#8d99ae', 'clock': '#666', 'reset': '#666',
};
function protoColor(p) { return PROTO_COLOR[p] || '#8b929c'; }

async function showDiagram(scope, mode) {
  if (scope === undefined || scope === null) scope = DG.scope !== null && $('diagdlg').open ? DG.scope : (S.scope || '');
  if (mode) DG.mode = mode;
  $('dg-m-diagram').classList.toggle('primary', DG.mode === 'diagram');
  $('dg-m-treemap').classList.toggle('primary', DG.mode === 'treemap');
  $('dg-metric').hidden = DG.mode !== 'treemap';
  $('dg-ask').hidden = DG.mode === 'treemap';
  if (DG.mode === 'treemap') return showTreemap(scope);
  let d;
  try { d = await api('/api/diagram?scope=' + encodeURIComponent(scope)); } catch (e) { toast(e.message); return; }
  DG.scope = d.scope; DG.data = d;
  renderDiagram(d);
  // not modal: the context menu and the toasts live outside the dialog
  if (!$('diagdlg').open) $('diagdlg').show();
}

// -- treemap: the hierarchy below a scope, each scope as large as what it holds
async function showTreemap(scope) {
  let t;
  try { t = await api('/api/tree?scope=' + encodeURIComponent(scope) + '&depth=4&limit=60'); } catch (e) { toast(e.message); return; }
  DG.scope = scope; DG.tree = t;
  if (!$('diagdlg').open) $('diagdlg').show();  // open first: the treemap fills the pane's real size
  renderTreemap(t);
}
window.addEventListener('resize', () => { if ($('diagdlg').open && DG.mode === 'treemap' && DG.tree) renderTreemap(DG.tree); });

function dgCrumbs(scope, module) {
  const crumbs = $('dg-crumbs');
  crumbs.textContent = '';
  const comps = scope ? scope.split('.') : [];
  const top = document.createElement('a'); top.textContent = '(top)'; top.onclick = () => showDiagram('');
  crumbs.append(top);
  comps.forEach((c, i) => {
    crumbs.append(' . ');
    const a = document.createElement('a'); a.textContent = c;
    const sc = comps.slice(0, i + 1).join('.');
    a.onclick = () => showDiagram(sc);
    crumbs.append(a);
  });
  if (module) { const m = document.createElement('span'); m.className = 'mod'; m.textContent = '(' + module + ')'; crumbs.append(m); }
  $('dg-up').disabled = !scope;
}

// squarified treemap: rows of rectangles whose aspect ratio stays near 1
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((s, it) => s + it.value, 0);
  if (!total || w <= 0 || h <= 0) return out;
  let rest = items.slice();
  let cx = x, cy = y, cw = w, ch = h, remaining = total;
  while (rest.length) {
    const horizontal = cw >= ch;  // lay a row along the shorter side
    const side = horizontal ? ch : cw;
    let row = [], rowSum = 0, worst = Infinity;
    while (rest.length) {
      const it = rest[0];
      const sum = rowSum + it.value;
      const area = (cw * ch) * sum / remaining;
      const thick = area / side;
      let wst = 0;
      for (const r of row.concat([it])) { const len = (cw * ch) * r.value / remaining / thick; wst = Math.max(wst, thick / len, len / thick); }
      if (row.length && wst > worst) break;
      row.push(it); rowSum = sum; worst = wst; rest.shift();
    }
    const thick = (cw * ch) * rowSum / remaining / side;
    let off = 0;
    for (const r of row) {
      const len = (cw * ch) * r.value / remaining / thick;
      out.push(horizontal ? { it: r, x: cx, y: cy + off, w: thick, h: len } : { it: r, x: cx + off, y: cy, w: len, h: thick });
      off += len;
    }
    if (horizontal) { cx += thick; cw -= thick; } else { cy += thick; ch -= thick; }
    remaining -= rowSum;
  }
  return out;
}

function tmValue(n) {
  if (DG.metric === 'scopes') return n.scopes + 1;
  if (DG.metric === 'loc') return n.loc || (n.kids.length ? n.kids.reduce((s, k) => s + tmValue(k), 0) : 1);
  return n.signals;
}

function tmColor(name, depth) {
  let h = 0;
  for (const c of (name || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue} 45% ${Math.max(22, 48 - depth * 7)}%)`;
}

function renderTreemap(t) {
  const svg = $('dg-svg');
  svg.textContent = '';
  dgCrumbs(t.scope, t.module);
  const box = $('dg-box');
  const W = Math.max(600, box.clientWidth - 4), H = Math.max(400, box.clientHeight - 4);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', W); svg.setAttribute('height', H);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); (parent || svg).appendChild(e); return e; };
  const fmt = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
  const metricName = { signals: 'sig', scopes: 'scopes', loc: 'lines' }[DG.metric];
  $('dg-msg').textContent = `${fmt(t.signals)} signals · ${t.scopes} scopes below${t.module ? ' · ' + t.module : ''}`;
  const draw = (node, x, y, w, h, depth, parent) => {
    const items = node.kids.map((k) => ({ value: Math.max(tmValue(k), 1e-9), node: k })).filter((it) => it.value > 0);
    const pad = depth === 0 ? 0 : 3, head = depth === 0 ? 0 : (h > 34 && w > 60 ? 16 : 0);
    const inner = { x: x + pad, y: y + pad + head, w: w - 2 * pad, h: h - 2 * pad - head };
    if (!items.length || inner.w < 8 || inner.h < 8) return;
    for (const r of squarify(items, inner.x, inner.y, inner.w, inner.h)) {
      const k = r.it.node;
      const leaf = !k.kids.length || r.w < 40 || r.h < 30;
      const g = el('g', { class: 'tm ' + (leaf ? 'leaf' : 'branch') + (k.scope && k.scope === S.scope ? ' on' : '') }, parent);
      el('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: tmColor(k.module || k.name, depth) }, g);
      const label = k.name + (k.module && k.module !== k.name ? ' · ' + k.module : '');
      const sub = `${fmt(k.signals)} sig · ${k.scopes} scopes${k.loc ? ' · ' + fmt(k.loc) + ' lines' : ''}`;
      if (r.w > 50 && r.h > 16) {
        const tx = el('text', { x: r.x + 5, y: r.y + 13 }, g); tx.textContent = label.length > r.w / 6.5 ? label.slice(0, Math.max(3, r.w / 6.5 - 1)) + '…' : label;
        if (r.h > 30 && !(!leaf && r.h > 34)) { const t2 = el('text', { x: r.x + 5, y: r.y + 26, class: 'sub' }, g); t2.textContent = sub; }
        else if (!leaf && r.w > 120) { const t2 = el('text', { x: r.x + r.w - 5, y: r.y + 13, class: 'sub', 'text-anchor': 'end' }, g); t2.textContent = sub; }
      }
      const title = el('title', {}, g); title.textContent = `${k.scope || k.name}\n${sub}${k.module ? '\nmodule ' + k.module : ''}`;
      if (k.scope) {
        g.querySelector('rect').addEventListener('click', (e) => { e.stopPropagation(); if (leaf || e.altKey) { S.scope = k.scope; S.pick.clear(); renderTree(); renderSigList(); showTreemap(k.scope); } else { S.scope = k.scope; S.pick.clear(); renderTree(); renderSigList(); showTreemap(k.scope); } });
        g.querySelector('rect').addEventListener('dblclick', (e) => { e.stopPropagation(); showDiagram(k.scope, 'diagram'); });
        g.querySelector('rect').addEventListener('contextmenu', (e) => treeMenu(e, { path: k.scope, name: k.name }));
      }
      if (!leaf) draw(k, r.x, r.y, r.w, r.h, depth + 1, g);
    }
  };
  draw(t, 0, 0, W, H, 0, svg);
}

$('dg-m-diagram').onclick = () => showDiagram(DG.scope, 'diagram');
$('dg-m-treemap').onclick = () => showDiagram(DG.scope, 'treemap');
$('dg-metric').onchange = () => { DG.metric = $('dg-metric').value; if (DG.tree) renderTreemap(DG.tree); };

function renderDiagram(d) {
  const svg = $('dg-svg');
  svg.textContent = '';
  dgCrumbs(d.scope, d.module);
  $('dg-msg').textContent = d.index ? `${d.boxes.length} instances · ${d.edges.length} connections` : `${d.boxes.length} scopes · no source index, so no connections (start with --rtl or choose the RTL in Open…)`;

  // nodes: the boxes, plus the scope's own ports as an entry and an exit node
  const nodes = new Map();
  const inB = d.ports.filter((b) => b.dir !== 'out');
  const outB = d.ports.filter((b) => b.dir === 'out');
  if (d.ports.length) {
    nodes.set('', { name: '', kind: 'port', in: [], out: inB, label: d.scope ? 'ports in' : '', rank: 0 });
    nodes.set('\u0000out', { name: '\u0000out', kind: 'port', in: outB, out: [], label: 'ports out', rank: null });
  }
  for (const b of d.boxes) {
    const left = b.bundles.filter((x) => x.dir === 'in' || x.dir === 'mixed' || !x.dir);
    const right = b.bundles.filter((x) => x.dir === 'out');
    nodes.set(b.name, { name: b.name, kind: (b.in_dump ? 'box' : 'ghost') + (b.iface ? ' iface' : ''), box: b, in: left, out: right, rank: null });
  }
  const edges = d.edges.map((e) => ({ ...e, to: e.to === '' ? '\u0000out' : e.to }));
  const RESPONSE = new Set(['slave', 'sink', 'completer', 'manager', 'agent', 'responder']);
  const isPlumbing = (e) => e.protocol === 'clock' || e.protocol === 'reset';
  // ranks: longest path from the sources along the request direction (a
  // slave's response edge and the clock / reset fan-out do not place a box)
  const preds = new Map([...nodes.keys()].map((k) => [k, []]));
  // two boxes that drive each other with no master / slave between them:
  // an even exchange (channel 0 and 1 syncing, the same width each way)
  // makes them peers, neither before the other; an uneven one goes the way
  // of the source, the instance written first being upstream
  const widthTo = new Map(), reqTo = new Map();
  for (const e of edges) if (!isPlumbing(e)) { const k = e.from + '\u0001' + e.to; widthTo.set(k, (widthTo.get(k) || 0) + e.width); reqTo.set(k, (reqTo.get(k) || 0) + (e.req || 0)); }
  const orderOf = (n) => (nodes.get(n) && nodes.get(n).box ? nodes.get(n).box.order : -1);
  const skip = (e) => {
    if (e.role) return false;
    const kf = e.from + '\u0001' + e.to, kb = e.to + '\u0001' + e.from;
    if (!widthTo.has(kb)) return false;
    // what the names say first (cmd / valid / addr forward, ready / ack / rdata back),
    // then an even exchange makes peers, then the order in the source
    const rf = reqTo.get(kf), rb = reqTo.get(kb);
    if (rf !== rb) return rf < rb;
    const fwd = widthTo.get(kf), back = widthTo.get(kb);
    if (Math.abs(fwd - back) <= 0.15 * Math.max(fwd, back)) return true;  // peers
    return orderOf(e.from) > orderOf(e.to);
  };
  for (const e of edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to) || e.from === e.to || isPlumbing(e) || e.undirected || RESPONSE.has(e.role) || skip(e)) continue;
    preds.get(e.to).push(e.from);
  }
  const state = new Map();
  const rankOf = (k) => {
    const n = nodes.get(k);
    if (n.rank !== null) return n.rank;
    if (state.get(k) === 1) return 1;  // a cycle: stop here
    state.set(k, 1);
    let r = 1;
    for (const p of preds.get(k)) r = Math.max(r, rankOf(p) + 1);
    n.rank = r; state.set(k, 2);
    return r;
  };
  for (const k of nodes.keys()) if (k !== '\u0000out') rankOf(k);
  let maxRank = 1;
  for (const n of nodes.values()) if (n.name !== '\u0000out' && n.rank > maxRank) maxRank = n.rank;
  if (nodes.has('\u0000out')) nodes.get('\u0000out').rank = maxRank + 1;
  // sizes
  for (const n of nodes.values()) {
    const rows = Math.max(1, n.in.length, n.out.length);
    const sig = n.box ? n.box.signals : 0;
    n.w = n.kind === 'port' ? 150 : 200;
    n.h = Math.max(44, 38 + 13 * rows + (n.kind === 'port' ? 0 : 20)) + (sig ? Math.min(60, 7 * Math.log2(1 + sig)) : 0);
  }
  // columns, ordered so that connected boxes sit side by side: the
  // barycentre of the neighbours, swept left to right and back a few times
  // (a pair like hif0 → ch0, hif1 → ch1 then lines up), names breaking ties
  const cols = [];
  for (const n of nodes.values()) (cols[n.rank] = cols[n.rank] || []).push(n);
  const succs = new Map([...nodes.keys()].map((k) => [k, []]));
  for (const [k, ps] of preds) for (const p of ps) succs.get(p).push(k);
  const order = new Map();  // name -> position in its column
  const place = (col) => col.forEach((n, i) => order.set(n.name, i));
  cols.forEach((col) => { col.sort((a, b) => (b.box ? b.box.signals : 0) - (a.box ? a.box.signals : 0) || a.name.localeCompare(b.name)); place(col); });
  const bary = (n, side) => { const ns = side.get(n.name).map((p) => order.get(p)).filter((v) => v !== undefined); return ns.length ? ns.reduce((s, v) => s + v, 0) / ns.length : null; };
  const sweep = (side, cs) => {
    for (const col of cs) {
      if (!col) continue;
      const keyed = col.map((n, i) => [bary(n, side), i, n]);
      keyed.sort((a, b) => ((a[0] ?? a[1]) - (b[0] ?? b[1])) || a[2].name.localeCompare(b[2].name));
      col.length = 0; col.push(...keyed.map((k) => k[2])); place(col);
    }
  };
  for (let pass = 0; pass < 3; pass++) {
    sweep(preds, cols.slice(1));
    sweep(succs, cols.slice(0, -1).reverse());
  }
  sweep(preds, cols.slice(1));
  const yOf = new Map();
  cols.forEach((col) => {
    let y = 24;
    for (const n of col) { n.y = y; yOf.set(n.name, y + n.h / 2); y += n.h + 22; }
  });
  const colX = [];
  let x = 24;
  cols.forEach((col, r) => { colX[r] = x; if (col) x += Math.max(...col.map((n) => n.w)) + 190; });
  for (const n of nodes.values()) n.x = colX[n.rank];
  const W = x + 24, H = Math.max(200, ...[...nodes.values()].map((n) => n.y + n.h + 24));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', W); svg.setAttribute('height', H);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); (parent || svg).appendChild(e); return e; };
  const text = (parent, x, y, s, cls, anchor) => { const t = el('text', { x, y, class: cls || '', 'text-anchor': anchor || 'start' }, parent); t.textContent = s; return t; };
  const stubY = (n, side, bundle) => { const list = side === 'in' ? n.in : n.out; const i = Math.max(0, list.indexOf(bundle)); return n.y + 38 + (n.kind === 'port' ? 0 : 14) + i * 13; };
  const bundleOf = (n, side, name) => (side === 'in' ? n.in : n.out).find((b) => b.name === name);
  // edges first, under the boxes; labels of the edges between the same two
  // boxes are spread along the way so that they do not pile up, and only
  // the three widest of a pair get one (the rest say it on hover)
  const pairSeen = new Map();
  const pairCount = new Map();
  for (const e of edges) { const pk = [e.from, e.to].sort().join('\u0001'); pairCount.set(pk, (pairCount.get(pk) || 0) + 1); }
  const pairRank = new Map();
  for (const e of [...edges].sort((a, b) => b.width - a.width)) { const pk = [e.from, e.to].sort().join('\u0001'); const r = pairRank.get(pk) || 0; e._rank = r; pairRank.set(pk, r + 1); }
  // wires run orthogonally, like a schematic: out of the source, along a
  // vertical lane in the gap between the columns, into the sink. Each wire
  // in a gap gets its own lane so that they do not lie on each other
  const lanes = new Map();  // gap key -> next lane
  const laneOf = (key) => { const k = lanes.get(key) || 0; lanes.set(key, k + 1); return k; };
  const stubSide = (n, side) => (side === 'in' ? n.x : n.x + n.w);
  for (const e of edges) {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!a || !b) continue;
    const fb = bundleOf(a, 'out', e.bundle) || a.out[0], tb = b.in.find((x) => e.nets.some((nt) => x.signals.includes(nt[2]))) || b.in[0];
    const undirected = !!e.undirected;
    // an undirected net leaves the right side and enters the left side when
    // the boxes are in order, else it loops like a peer link
    const x1 = stubSide(a, 'out'), y1 = fb ? stubY(a, 'out', fb) : (undirected && a.in.length && !a.out.length ? stubY(a, 'in', a.in.find((x) => e.nets.some((nt) => x.signals.includes(nt[0]))) || a.in[0]) : a.y + a.h / 2);
    let x2 = stubSide(b, 'in'), y2 = tb ? stubY(b, 'in', tb) : b.y + b.h / 2;
    const g = el('g', { class: 'edge' + (isPlumbing(e) ? ' plumbing' : '') + (undirected ? ' undirected' : '') });
    const sw = isPlumbing(e) || undirected ? 1 : 1 + Math.min(5, Math.log2(1 + e.width) / 2);
    const color = undirected ? '#8b929c' : protoColor(e.protocol);
    let d, ax, ay, dir;  // the wire, and where its arrowhead points
    if (a.rank === b.rank || b.rank < a.rank) {
      // peers in one column (or a wire back to an earlier column): out to the
      // right, down or up along a lane, back in on the right side of the sink
      x2 = b.x + b.w;
      const lane = laneOf('loop' + a.rank);
      const mx = Math.max(x1, x2) + 24 + lane * 9;
      d = `M${x1},${y1} H${mx} V${y2} H${x2}`;
      ax = x2; ay = y2; dir = -1;
    } else {
      const lane = laneOf('gap' + a.rank);
      const gap = b.x - x1;
      const mx = x1 + 22 + ((lane * 9) % Math.max(10, gap - 44));
      d = `M${x1},${y1} H${mx} V${y2} H${x2}`;
      ax = x2; ay = y2; dir = 1;
    }
    el('path', { d, stroke: color, 'stroke-width': sw.toFixed(1), fill: 'none' }, g);
    if (!undirected) el('path', { d: `M${ax},${ay} l${-6 * dir},-4 v8 z`, fill: color, stroke: 'none', class: 'arrow' }, g);
    if (!isPlumbing(e) && !undirected && e._rank < 3) {
      // the label sits on the first horizontal run, a line lower for each
      // further wire of the same pair of boxes
      const pk = [a.name, b.name].sort().join('\u0001');
      const k = pairSeen.get(pk) || 0;
      pairSeen.set(pk, k + 1);
      const label = (e.label ? `“${e.label}” ` : '') + (e.protocol || (e.label ? '' : e.bundle)) + (e.role ? ' ' + e.role : '') + ` ${e.width}b`;
      text(g, x1 + 6, y1 - 3 + k * 12, label.replace(/\s+/g, ' ').trim(), '', 'start');
    } else if (undirected) {
      const label = `${e.bundle} ${e.width}b`;
      const tl = text(g, x1 + 6, y1 - 3, label, 'undirected', 'start');
      tl.setAttribute('opacity', '.8');
    }
    g.addEventListener('click', () => {
      const pre = d.scope ? d.scope + '.' : '';
      const names = e.nets.map((nt) => (e.from ? pre + e.from + '.' + nt[0] : pre + nt[1])).filter((n) => S.width.has(n));
      if (!names.length) { toast('none of these signals is in the dump'); return; }
      addRows(names);
      toast(`added ${names.length} signals of ${e.bundle}`);
    });
    const title = el('title', {}, g);
    title.textContent = e.nets.map((nt) => `${e.from || '(ports)'}.${nt[0]}  →  ${nt[1]}  →  ${e.to === '\u0000out' ? '(ports)' : e.to}.${nt[2]}`).join('\n');
  }
  // boxes
  for (const n of nodes.values()) {
    const g = el('g', { class: 'box ' + n.kind + (n.box && n.box.scope === S.scope ? ' on' : ''), transform: `translate(${n.x},${n.y})` });
    el('rect', { width: n.w, height: n.h }, g);
    const stubCls = (b) => 'stub' + (b.protocol || b.label ? ' proto' : ' unknown');
    const stub = (x, y, b, anchor, boxName, txt) => { const t = text(g, x, y, txt, stubCls(b), anchor); t.addEventListener('contextmenu', (e) => bundleMenu(e, boxName, b)); return t; };
    if (n.kind === 'port') {
      text(g, n.w / 2, 18, n.label, 'name', 'middle');
      n.in.forEach((b, i) => stub(8, 38 + i * 13, b, 'start', '', bundleLabel(b)));
      n.out.forEach((b, i) => stub(n.w - 8, 38 + i * 13, b, 'end', '', bundleLabel(b)));
    } else {
      const b = n.box;
      text(g, 10, 18, b.name, 'name');
      text(g, 10, 32, (b.module ? b.module + (b.iface ? ' (interface)' : '') + '  ·  ' : '') + `${b.signals} sig · ${b.insts} inst` + (b.loc ? ` · ${b.loc} lines` : '') + (b.in_dump ? '' : ' · not dumped'), 'dim');
      n.in.forEach((x, i) => stub(8, 52 + i * 13, x, 'start', b.name, '▸ ' + bundleLabel(x)));
      n.out.forEach((x, i) => stub(n.w - 8, 52 + i * 13, x, 'end', b.name, bundleLabel(x) + ' ▸'));
      g.addEventListener('click', () => { S.scope = b.scope; S.pick.clear(); renderTree(); renderSigList(); for (const o of svg.querySelectorAll('.box.on')) o.classList.remove('on'); g.classList.add('on'); });
      g.addEventListener('dblclick', () => showDiagram(b.scope));
      g.addEventListener('contextmenu', (e) => treeMenu(e, { path: b.scope, name: b.name }));
      const title = el('title', {}, g);
      title.textContent = b.scope + '\n' + b.bundles.map((x) => bundleLabel(x) + ': ' + x.signals.join(', ')).join('\n');
    }
  }
}

function bundleLabel(b) {
  let tag = b.protocol && b.protocol !== 'clock' && b.protocol !== 'reset' ? `${b.protocol}${b.role ? ' ' + b.role : ''}` : '';
  if (b.label) tag = `“${b.label}”` + (tag ? ' ' + tag : '');  // what a person or the agent called it
  const name = b.protocol && b.name.toLowerCase() === b.protocol.toLowerCase() ? '' : b.name;  // "apb APB" says it once
  return [name, tag, `${b.width}b`].filter(Boolean).join(' ');
}

// right-click on a bundle: name it, ask the agent, or add its signals
function bundleMenu(e, boxName, b) {
  e.preventDefault(); e.stopPropagation();
  const key = boxName + '/' + b.name;
  const pre = (DG.scope ? DG.scope + '.' : '') + (boxName ? boxName + '.' : '');
  const names = b.signals.map((s) => pre + s).filter((n) => S.width.has(n));
  const items = [
    { label: `Name ${b.name}…`, fn: async () => {
      const text = prompt(`What is ${key}?  (${b.signals.slice(0, 6).join(', ')}${b.signals.length > 6 ? ', …' : ''})`, b.label || '');
      if (text === null) return;
      await cmd('label', { scope: DG.scope, bundle: key, text, source: 'ui' });
      showDiagram(DG.scope);
    } },
    { label: `Ask AI what ${b.name} is`, fn: () => askLabels([key]) },
  ];
  if (b.label) items.push({ label: 'Remove the name', fn: async () => { await cmd('label', { scope: DG.scope, bundle: key, clear: true }); showDiagram(DG.scope); } });
  items.push(null, { label: `Add its ${names.length} signals to the waveform`, fn: () => { if (names.length) { addRows(names); toast(`added ${names.length} signals`); } else toast('none of these signals is in the dump'); } });
  showMenu(e.clientX, e.clientY, items);
}

// the unidentified bundles of the scope, to the agent: it answers with `periscope.py label`
function askLabels(keys) {
  const d = DG.data;
  if (!d) return;
  const all = [];
  for (const b of d.boxes) for (const bd of b.bundles) all.push([b.name + '/' + bd.name, bd, b.name]);
  for (const bd of d.ports) all.push(['/' + bd.name, bd, '']);
  const want = keys ? all.filter(([k]) => keys.includes(k)) : all.filter(([k]) => d.unlabelled.includes(k));
  if (!want.length) { toast('every interface here is identified'); return; }
  const lines = want.map(([k, bd, box]) => `- ${k}: ${bd.signals.join(', ')}${bd.dir ? '  (' + bd.dir + ')' : ''}`);
  const text = `In scope ${d.scope || '(top)'}${d.module ? ' (module ' + d.module + ')' : ''} the block diagram has interface bundles that the signal names did not identify. ` +
    `Tell what each one is (a bus protocol, a custom interface, a group of controls...) from the signals and the source, and name it with:\n` +
    `  periscope.py label '${d.scope}' <box/bundle> "<what it is>"\n${lines.join('\n')}`;
  cmd('ask', { text }).then((r) => { if (r) toast(S.state && S.state.listeners > 0 ? 'Asked. The agent is listening.' : 'Asked. No agent is listening now; it will get it from `periscope.py inbox`.'); });
}

// labels given while the diagram is open (by the agent) show up at once
let lastLabelsJson = null;
function followLabels(st) {
  const j = JSON.stringify(st.iflabels || {});
  if (lastLabelsJson !== null && j !== lastLabelsJson && $('diagdlg').open && DG.scope !== null) showDiagram(DG.scope);
  lastLabelsJson = j;
}

$('b-diag').onclick = () => showDiagram();
$('dg-ask').onclick = () => askLabels(null);
$('dg-close').onclick = () => $('diagdlg').close();
$('diagdlg').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); $('diagdlg').close(); } });
$('dg-up').onclick = () => { if (DG.scope) showDiagram(DG.scope.split('.').slice(0, -1).join('.')); };

function globRe(p) {
  return new RegExp('^' + p.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('') + '$', 'i');
}

let listed = [];
function renderSigList() {
  const box = $('siglist');
  box.textContent = '';
  const f = $('filter').value.trim();
  const node = findNode(S.scope) || TREE;
  if (!f) listed = node.sigs.slice();
  else if (S.lazy) {
    // the names live on the server: ask it, and render when the answer comes
    const prefix = S.scope ? S.scope + '.' : '';
    const pat = filterGlob(f);
    const seq = (S.filterSeq = (S.filterSeq || 0) + 1);
    api('/api/names?pattern=' + encodeURIComponent(prefix + pat) + '&limit=500').then((r) => {
      if (seq !== S.filterSeq) return;
      listed = r.signals;
      for (const [n, w] of listed) S.width.set(n, w);
      renderSigListNow(f, prefix, r.total);
    }).catch((e) => toast(e.message));
    return;
  } else {
    const prefix = S.scope ? S.scope + '.' : '';
    const re = /[*?]/.test(f) ? globRe(filterGlob(f)) : null;
    const lf = f.toLowerCase();
    listed = S.all.filter(([n]) => n.startsWith(prefix) && (re ? re.test(n.slice(prefix.length)) || re.test(n.split('.').pop()) : n.toLowerCase().includes(lf)));
  }
  renderSigListNow(f, S.scope ? S.scope + '.' : '', listed.length);
}

// The filter finds its text anywhere in a name: "hnf" and "*hnf" alike list
// hnf_mmr_awvalid. * and ? are wildcards inside; nothing anchors.
function filterGlob(f) {
  let pat = f;
  if (!pat.startsWith('*')) pat = '*' + pat;
  if (!pat.endsWith('*')) pat += '*';
  return pat;
}

function renderSigListNow(f, prefix0, total) {
  const box = $('siglist');
  box.textContent = '';
  const LIMIT = 2000;
  ensureDims(listed.slice(0, LIMIT).filter(([, w]) => w > 1).map(([n]) => n));
  const prefix = f ? (S.scope ? S.scope + '.' : '') : (S.scope ? S.scope + '.' : '');
  // an entry, and below it (unfolded) the elements of its declared shape or
  // its bits, which can be picked and added like any signal
  const entry = (n, w, kind, i, depth) => {
    const d = document.createElement('div');
    d.className = 'sig' + (S.pick.has(n) ? ' on' : '') + (depth ? ' slice' : '');
    d.draggable = true;
    if (depth) d.style.paddingLeft = (8 + 14 * depth) + 'px';
    if (w > 1) {
      const open = S.listOpen.has(n);
      const x = document.createElement('span'); x.className = 'xp' + (open ? ' open' : ''); x.textContent = open ? '▾' : '▸';
      x.title = open ? 'fold' : 'unfold into elements (or bits)';
      x.onclick = (e) => {
        e.stopPropagation();
        if (open) S.listOpen.delete(n);
        else if (childSlicesOf(n, w) === null) { toast(`${sliceLabel(n)} is ${w} bits wide and its declared shape is not known: too many rows`); return; }
        else S.listOpen.add(n);
        renderSigList();
      };
      d.append(x);
    } else {
      const x = document.createElement('span'); x.className = 'xp'; x.textContent = ' ';
      d.append(x);
    }
    const a = document.createElement('span'); a.textContent = depth ? sliceLabel(n) : (n.startsWith(prefix) ? n.slice(prefix.length) : n);
    // the declared type and direction, as the dump says: "out logic", "wire"
    const k = document.createElement('span'); k.className = 'k';
    const dir = (kind || '').split(' ')[0];
    if (dir === 'in' || dir === 'out' || dir === 'inout') k.classList.add(dir);
    k.textContent = kind || '';
    const b = document.createElement('span'); b.className = 'w'; b.textContent = depth ? sliceRange(n, w) : rangeOf(n, w);
    const right = document.createElement('span'); right.className = 'r'; right.append(k, b);
    d.append(a, right);
    const sl = sliceOf(n);
    d.title = (sl ? `bits [${sl.hi}:${sl.lo}] of ${sl.base}` : n + (kind ? '  (' + kind + ')' : '') + (w > 1 ? '  ' + rangeTitle(n, w) : ''));
    d.onclick = (e) => {
      if (e.shiftKey && S.pickAnchor != null && i != null) {
        const [lo, hi] = [Math.min(S.pickAnchor, i), Math.max(S.pickAnchor, i)];
        for (let k = lo; k <= hi; k++) S.pick.add(listed[k][0]);
      } else if (e.ctrlKey || e.metaKey) { S.pick.has(n) ? S.pick.delete(n) : S.pick.add(n); S.pickAnchor = i; }
      else { S.pick = new Set([n]); S.pickAnchor = i; }
      renderSigList();
    };
    d.ondblclick = () => addRows([n]);
    d.ondragstart = (e) => {
      if (!S.pick.has(n)) { S.pick = new Set([n]); }
      e.dataTransfer.setData('text/x-wv-signals', JSON.stringify([...S.pick]));
      e.dataTransfer.effectAllowed = 'copy';
    };
    box.appendChild(d);
    if (w > 1 && S.listOpen.has(n) && depth < 6) {
      for (const c of childSlicesOf(n, w) || []) entry(c.name, c.w, '', null, depth + 1);
    }
  };
  listed.slice(0, LIMIT).forEach(([n, w, kind], i) => entry(n, w, kind, i, 0));
  if (listed.length > LIMIT) {
    const m = document.createElement('div'); m.className = 'more';
    m.textContent = `… ${listed.length - LIMIT} more, narrow the filter`;
    box.appendChild(m);
  }
}

async function addRows(names, index) {
  const have = new Set(S.rows.map((r) => r.name));
  if (S.lazy) await ensureWidths(names);  // the names may come from a search, widths not yet known
  const add = names.filter((n) => !have.has(n)).map((n) => ({ name: n, radix: 'hex', w: S.width.get(n) || 1 }));
  if (!add.length) return;
  if (index == null) S.rows.push(...add); else S.rows.splice(index, 0, ...add);
  renderRows(); pushRows(); requestData(); fetchValues();
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

const canvas = $('wave');
const ctx = canvas.getContext('2d');
function canvasW() { return Math.max(100, $('wavebox').clientWidth); }

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const g = (k) => cs.getPropertyValue(k).trim();
  S.colors = {
    bg: g('--wbg'), wave: g('--wave'), bus: g('--wbus'), fill: g('--wfill'), x: g('--wx'), xfill: g('--wxfill'),
    z: g('--wz'), text: g('--wtext'), grid: g('--grid'), edge: g('--edge'), cursor: g('--cursor'),
    marker: g('--marker'), ann: g('--ann'), ruler: g('--ruler'), rtext: g('--rtext'), rowsel: g('--rowsel'),
    dense: g('--dense'), line: g('--line'), loading: g('--loading'), arrow: g('--arrow'), comment: g('--comment'),
  };
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

let drawPending = false;
function draw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; drawNow(); });
}

function drawNow() {
  if (!S.colors) readColors();
  const C = S.colors;
  const box = $('wavebox');
  const W = box.clientWidth, H = box.clientHeight, dpr = window.devicePixelRatio || 1;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
  const [v0, v1] = S.view;
  const span = v1 - v0;
  const X = (t) => (t - v0) / span * W;
  const scrollTop = $('lists').scrollTop;
  const E = edgesInView();
  const sl = slots();
  ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';

  // clock edge gridlines
  let cycStep = 0;
  if (E && E.edges && E.period) {
    const ppx = E.period / span * W;
    if (ppx >= 5) {
      ctx.fillStyle = C.edge;
      for (const e of E.edges) { const x = X(e); if (x >= 0 && x <= W) ctx.fillRect(Math.round(x), RULER, 1, H - RULER); }
    }
    cycStep = niceStep(Math.max(1, 46 / Math.max(ppx, 1e-9)));
  }

  // rows
  ctx.save();
  ctx.beginPath(); ctx.rect(0, RULER, W, H - RULER); ctx.clip();
  const first = Math.max(0, Math.floor(scrollTop / ROW));
  const last = Math.min(S.rows.length - 1, Math.ceil((scrollTop + H) / ROW));
  for (let i = first; i <= last; i++) {
    const r = S.rows[i];
    const top = RULER + i * ROW - scrollTop;
    if (S.selected.has(r.name)) { ctx.fillStyle = C.rowsel; ctx.fillRect(0, top, W, ROW); }
    if (r.div) { if (r.div !== 'blank') drawDivider(r, top, W, C); continue; }
    drawSignal(rowData(r.name, sl), r, top, W, X, C);
  }
  ctx.restore();

  // ruler
  ctx.fillStyle = C.ruler; ctx.fillRect(0, 0, W, RULER);
  ctx.fillStyle = C.line; ctx.fillRect(0, RULER - 1, W, 1);
  const step = niceStep(span / Math.max(1, W / 110));
  ctx.fillStyle = C.rtext; ctx.strokeStyle = C.rtext;
  ctx.textAlign = 'left';
  for (let t = Math.ceil(v0 / step) * step; t <= v1; t += step) {
    const x = Math.round(X(t)) + 0.5;
    ctx.fillRect(x - 0.5, 0, 1, 7);
    ctx.fillText(fmtT(t), x + 3, 8);
  }
  if (E && E.edges && cycStep) {
    ctx.textAlign = 'center';
    E.edges.forEach((e, k) => {
      const c = E.edge0 + k;
      if (c % cycStep) return;
      const x = X(e);
      if (x < -20 || x > W + 20) return;
      ctx.fillRect(Math.round(x), RULER - 6, 1, 6);
      ctx.fillText(String(c), x, RULER - 13);
    });
  }
  // annotations
  const st = S.state;
  if (st) {
    for (const a of st.annotations) {
      const x = Math.round(X(a.time)) + 0.5;
      if (x < 0 || x > W) continue;
      ctx.strokeStyle = C.ann; ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(x, RULER); ctx.lineTo(x, H); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = C.ann; ctx.textAlign = 'left';
      const lbl = a.label || '●';
      const tw = ctx.measureText(lbl).width + 8;
      ctx.fillRect(x, RULER - 1, tw, 15);
      ctx.fillStyle = C.bg; ctx.fillText(lbl, x + 4, RULER + 6.5);
    }
  }
  drawMarks(st, W, H, X, C, scrollTop);
  // the transition a click would snap the cursor to
  if (S.hoverSnap && !S.drag) {
    const x = Math.round(X(S.hoverSnap.t)) + 0.5, top = RULER + S.hoverSnap.row * ROW - scrollTop;
    if (x >= 0 && x <= W && top + ROW > RULER) {
      ctx.strokeStyle = C.cursor; ctx.globalAlpha = 0.45; ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(x, RULER); ctx.lineTo(x, H); ctx.stroke(); ctx.setLineDash([]);
      ctx.globalAlpha = 1; ctx.fillStyle = C.cursor;
      const y = top + ROW / 2;
      ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x + 4, y); ctx.lineTo(x, y + 4); ctx.lineTo(x - 4, y); ctx.closePath(); ctx.fill();
    }
  }
  // marker and cursor
  const vline = (t, col, dash) => {
    if (t == null) return;
    const x = Math.round(X(t)) + 0.5;
    if (x < 0 || x > W) return;
    ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); ctx.setLineDash([]);
  };
  vline(S.marker, C.marker, [5, 4]);
  vline(S.cursor, C.cursor, []);
  if (S.cursor != null && S.marker != null) {
    const xa = X(S.marker), xb = X(S.cursor);
    if (Math.abs(xb - xa) > 30) {
      const y = H - 10, lo = Math.min(xa, xb), hi = Math.max(xa, xb);
      ctx.strokeStyle = C.marker; ctx.beginPath(); ctx.moveTo(lo, y); ctx.lineTo(hi, y); ctx.stroke();
      const a = cycleAt(S.cursor), b = cycleAt(S.marker);
      const txt = fmtT(Math.abs(S.cursor - S.marker)) + (a != null && b != null ? ` / ${Math.abs(a - b)} cyc` : '');
      ctx.textAlign = 'center';
      const tw = ctx.measureText(txt).width + 8;
      ctx.fillStyle = C.bg; ctx.fillRect((lo + hi) / 2 - tw / 2, y - 7, tw, 14);
      ctx.fillStyle = C.marker; ctx.fillText(txt, (lo + hi) / 2, y);
    }
  }
  // drag zoom box
  if (S.drag && S.drag.moved) {
    const lo = Math.min(S.drag.x0, S.drag.x1), hi = Math.max(S.drag.x0, S.drag.x1);
    ctx.fillStyle = 'rgba(78,161,255,0.15)'; ctx.fillRect(lo, 0, hi - lo, H);
    ctx.strokeStyle = 'rgba(78,161,255,0.8)'; ctx.strokeRect(lo + 0.5, 0.5, hi - lo, H - 1);
    ctx.fillStyle = C.rtext; ctx.textAlign = 'left';
    ctx.fillText(fmtT(xToT(lo)) + ' → ' + fmtT(xToT(hi)), lo + 4, RULER + 10);
  }
  renderReadout();
}

// ---------------------------------------------------------------------------
// Debug marks from a Periscope view file (.wvrc) or the context menu: named cursors,
// arrows between signal transitions, comments on the waveform
// ---------------------------------------------------------------------------

function drawDivider(r, top, W, C) {
  const y = Math.round(top + ROW / 2) + 0.5;
  ctx.strokeStyle = C.rtext; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  ctx.globalAlpha = 1;
  if (r.label) {
    ctx.textAlign = 'left';
    const tw = ctx.measureText(r.label).width + 10;
    ctx.fillStyle = C.bg; ctx.fillRect(8, top + 2, tw, ROW - 4);
    ctx.fillStyle = C.rtext; ctx.fillText(r.label, 13, top + ROW / 2);
  }
}

function rowMidY(name, scrollTop) {
  if (!name) return RULER + 7;
  const i = S.rows.findIndex((r) => r.name === name);
  return i < 0 ? null : RULER + i * ROW - scrollTop + ROW / 2;
}

function tag(text, x, y, col, C, align) {
  const tw = ctx.measureText(text).width + 8;
  const x0 = align === 'center' ? x - tw / 2 : x;
  ctx.fillStyle = col; ctx.fillRect(x0, y - 7, tw, 14);
  ctx.fillStyle = C.bg; ctx.textAlign = 'left'; ctx.fillText(text, x0 + 4, y + 0.5);
  return [x0, y - 7, x0 + tw, y + 7];
}

// Tags along one edge of the canvas, left to right: a tag that would overlap
// the one before it goes to the next lane (up from the bottom, down from the
// top), so that every label stays readable. Kept inside the canvas.
const TAG_LANE = 16;
function laneTags(items, W) {
  const lanes = [];  // right edge of the last tag in each lane
  items.sort((a, b) => a.x - b.x);
  for (const it of items) {
    it.w = ctx.measureText(it.text).width + 8;
    let x0 = it.center ? it.x - it.w / 2 : it.x;
    x0 = Math.max(2, Math.min(x0, W - it.w - 2));
    let k = lanes.findIndex((r) => r + 3 <= x0);
    if (k < 0) { k = lanes.length; lanes.push(0); }
    lanes[k] = x0 + it.w;
    it.x0 = x0; it.lane = k;
  }
  return items;
}

function drawMarks(st, W, H, X, C, scrollTop) {
  S.hits = [];
  if (!st) return;
  ctx.lineWidth = 1;
  // named cursors: a solid line and a tag at the bottom
  const ctags = [];
  (st.cursors || []).forEach((c) => {
    const x = Math.round(X(c.time)) + 0.5;
    if (x < -200 || x > W + 200) return;
    ctx.strokeStyle = c.color || C.ann; ctx.setLineDash([]);
    ctx.globalAlpha = 0.85;
    ctx.beginPath(); ctx.moveTo(x, RULER); ctx.lineTo(x, H); ctx.stroke();
    ctx.globalAlpha = 1;
    if (x >= 0 && x <= W) ctags.push({ x, text: c.name + (c.label ? ' ' + c.label : ''), center: true, c });
    else S.hits.push({ kind: 'cursors', name: c.name, x0: x - 4, y0: RULER, x1: x + 4, y1: H });
  });
  for (const t of laneTags(ctags, W)) {
    const y = H - 28 - t.lane * TAG_LANE;
    const b = tag(t.text, t.x0, y, t.c.color || C.ann, C);
    S.hits.push({ kind: 'cursors', name: t.c.name, x0: t.x - 4, y0: RULER, x1: t.x + 4, y1: H });
    S.hits.push({ kind: 'cursors', name: t.c.name, x0: b[0], y0: b[1], x1: b[2], y1: b[3] });
  }
  // comments on the time axis: like labels, in the comment's color
  const atags = [];
  (st.comments || []).forEach((c, i) => {
    if (c.signal) return;
    const x = Math.round(X(c.time)) + 0.5, col = c.color || C.comment;
    if (x < -300 || x > W) return;
    ctx.strokeStyle = col; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(x, RULER); ctx.lineTo(x, H); ctx.stroke(); ctx.setLineDash([]);
    atags.push({ x, text: c.text.split('\n')[0], col, i });
  });
  for (const t of laneTags(atags, W)) {
    const b = tag(t.text, t.x0, RULER + 6.5 + t.lane * TAG_LANE, t.col, C);
    S.hits.push({ kind: 'comments', index: t.i, x0: b[0] - 4, y0: b[1], x1: b[2], y1: b[3] });
  }
  ctx.save();
  ctx.beginPath(); ctx.rect(0, RULER, W, H - RULER); ctx.clip();
  // arrows: a gentle curve from one transition to another
  (st.arrows || []).forEach((a, i) => {
    const y1 = rowMidY(a.from.signal, scrollTop), y2 = rowMidY(a.to.signal, scrollTop);
    if (y1 == null || y2 == null) return;
    drawArrow(X(a.from.time), y1, X(a.to.time), y2, a.color || C.arrow, a.label, C, { kind: 'arrows', index: i });
  });
  // comments on a signal: a dot on the transition and a callout box
  (st.comments || []).forEach((c, i) => {
    if (!c.signal) return;
    const y = rowMidY(c.signal, scrollTop);
    if (y == null) return;
    const x = X(c.time), col = c.color || C.comment;
    if (x < -400 || x > W + 20) return;
    const lines = c.text.split('\n');
    const tw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 10, th = lines.length * 14 + 6;
    let bx = x + 16, by = y - ROW / 2 - th - 4;
    if (S.cmove && S.cmove.index === i) { bx = x + S.cmove.dx; by = y + S.cmove.dy; }  // being dragged
    else if (c.dx != null) { bx = x + c.dx; by = y + c.dy; }  // where it was dragged to
    else {
      if (bx + tw > W - 2) bx = x - 16 - tw;
      if (by < RULER + 2) by = y + ROW / 2 + 4;
    }
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(x, y);
    ctx.lineTo(bx < x ? bx + tw : bx, by + (by < y ? th : 0)); ctx.stroke();
    ctx.globalAlpha = 0.9; ctx.fillStyle = C.bg; ctx.fillRect(bx, by, tw, th); ctx.globalAlpha = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, th - 1);
    ctx.fillStyle = col; ctx.textAlign = 'left';
    lines.forEach((l, k) => ctx.fillText(l, bx + 5, by + 10 + k * 14));
    S.hits.push({ kind: 'comments', index: i, x0: Math.min(bx, x - 5), y0: Math.min(by, y - 5), x1: Math.max(bx + tw, x + 5), y1: Math.max(by + th, y + 5) });
    // the box itself: dragging it moves it (checked first, it is pushed last)
    S.hits.push({ kind: 'comments', index: i, box: true, ox: bx - x, oy: by - y, x0: bx, y0: by, x1: bx + tw, y1: by + th });
  });
  // the arrow being placed
  if (S.arrowFrom && S.mouse) {
    const y1 = rowMidY(S.arrowFrom.signal, scrollTop);
    if (y1 != null) drawArrow(X(S.arrowFrom.t), y1, S.mouse.x, S.mouse.y, C.arrow, null, C, null, true);
  }
  ctx.restore();
}

function drawArrow(x1, y1, x2, y2, col, label, C, hit, dashed) {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
  if (len < 2) return;
  const bend = Math.min(40, len * 0.18);
  const cx = (x1 + x2) / 2 - dy / len * bend, cy = (y1 + y2) / 2 + dx / len * bend;
  ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1.8;
  if (dashed) ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.quadraticCurveTo(cx, cy, x2, y2); ctx.stroke();
  ctx.setLineDash([]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(x1, y1, 3, 0, Math.PI * 2); ctx.fill();
  const ang = Math.atan2(y2 - cy, x2 - cx), hl = 9;
  ctx.beginPath(); ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - hl * Math.cos(ang - 0.4), y2 - hl * Math.sin(ang - 0.4));
  ctx.lineTo(x2 - hl * Math.cos(ang + 0.4), y2 - hl * Math.sin(ang + 0.4));
  ctx.closePath(); ctx.fill();
  const mx = 0.25 * x1 + 0.5 * cx + 0.25 * x2, my = 0.25 * y1 + 0.5 * cy + 0.25 * y2;
  if (label) {
    ctx.textAlign = 'center';
    const tw = ctx.measureText(label).width + 8;
    ctx.globalAlpha = 0.9; ctx.fillStyle = C.bg; ctx.fillRect(mx - tw / 2, my - 7, tw, 14); ctx.globalAlpha = 1;
    ctx.fillStyle = col; ctx.fillText(label, mx, my + 0.5);
  }
  if (hit) {
    for (let k = 0; k <= 10; k++) {
      const u = k / 10, px = (1 - u) * (1 - u) * x1 + 2 * u * (1 - u) * cx + u * u * x2, py = (1 - u) * (1 - u) * y1 + 2 * u * (1 - u) * cy + u * u * y2;
      S.hits.push({ ...hit, x0: px - 6, y0: py - 6, x1: px + 6, y1: py + 6 });
    }
  }
}

function hitAt(x, y) {
  for (let k = S.hits.length - 1; k >= 0; k--) {
    const h = S.hits[k];
    if (x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) return h;
  }
  return null;
}

// A time from a mouse position, snapped: to a transition of the signal on
// that row within SNAP_PX pixels, else to a clock edge within a few pixels,
// else the time under the mouse. snapAt also says what it snapped to.
const SNAP_PX = 8;
function rowChanges(name) {
  // the times where the row's value changes, from the tiles drawn now; not
  // inside a dense stretch (zoomed out, its changes are not there one by one)
  const d = rowData(name, slots());
  const out = [];
  for (let k = 1; k < d.pts.length; k++) {
    const t = d.pts[k][0];
    if (d.pts[k][1] === d.pts[k - 1][1] || d.dense.some((s) => s[0] <= t && t < s[1])) continue;
    out.push(t);
  }
  return out;
}
function snapAt(x, y) {
  const t = xToT(x), px = canvasW() / (S.view[1] - S.view[0]);
  const nearest = (ts, lim) => {
    let best = null;
    for (const e of ts) if (Math.abs(e - t) * px <= lim && (best == null || Math.abs(e - t) < Math.abs(best - t))) best = e;
    return best;
  };
  const i = y == null ? -1 : rowAtY(y);
  if (i >= 0 && !isDiv(S.rows[i])) {
    const e = nearest(rowChanges(S.rows[i].name), SNAP_PX);
    if (e != null) return { t: e, kind: 'edge' };
  }
  const E = edgesInView();
  if (E && E.edges) {
    const e = nearest(E.edges, 6);
    if (e != null) return { t: e, kind: 'clock' };
  }
  return { t: Math.round(t), kind: null };
}
function snapT(x, y) { return snapAt(x, y).t; }

// rc lines go through the server's parser, the same one a .wvrc file uses
const rcq = (text) => JSON.stringify(text);
async function rcLines(text, merge = true) {
  const r = await api('/api/cmd', { op: 'rc', args: { text, merge }, source: 'ui' }).catch((e) => { toast(e.message); return null; });
  if (r && r.result.warnings.length) toast(r.result.warnings.join('\n'));
  return r;
}

function markMenu(e) {
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const i = rowAtY(y), sig = i >= 0 && !isDiv(S.rows[i]) ? S.rows[i].name : '';
  const t = snapT(x, y), at = rcq(sig + '@' + t);
  const h = hitAt(x, y);
  const st = S.state || {};
  const items = [];
  if (h && h.kind === 'cursors') {
    items.push({ label: `Remove cursor ${h.name}`, fn: () => cmd('unmark', { kind: 'cursors', name: h.name }) });
  } else if (h && h.kind === 'arrows') {
    items.push({ label: 'Edit arrow label…', fn: () => {
      const a = st.arrows[h.index], txt = prompt('Arrow label', a.label || '');
      if (txt == null) return;
      cmd('unmark', { kind: 'arrows', index: h.index }).then(() => rcLines(`arrow ${rcq((a.from.signal || '') + '@' + a.from.time)} ${rcq((a.to.signal || '') + '@' + a.to.time)} ${rcq(txt)}${a.color ? ' color=' + a.color : ''}`));
    } });
    items.push({ label: 'Remove arrow', fn: () => cmd('unmark', { kind: 'arrows', index: h.index }) });
  } else if (h && h.kind === 'comments') {
    items.push({ label: 'Edit comment…', fn: () => {
      const c = st.comments[h.index], txt = prompt('Comment (\\n for a new line)', c.text.replace(/\n/g, '\\n'));
      if (txt == null) return;
      const pos = c.signal && c.dx != null ? ` pos=${c.dx},${c.dy}` : '';
      cmd('unmark', { kind: 'comments', index: h.index }).then(() => rcLines(`comment ${rcq((c.signal || '') + '@' + c.time)} ${rcq(txt)}${c.color ? ' color=' + c.color : ''}${pos}`));
    } });
    if (st.comments[h.index] && st.comments[h.index].dx != null) items.push({ label: 'Put the comment box back in place', fn: () => cmd('move_comment', { index: h.index, reset: true }) });
    items.push({ label: 'Remove comment', fn: () => cmd('unmark', { kind: 'comments', index: h.index }) });
  }
  if (items.length) items.push(null);
  items.push({ label: 'Named cursor here…', fn: () => {
    const used = new Set((st.cursors || []).map((c) => c.name));
    let def = 'A'; while (used.has(def)) def = String.fromCharCode(def.charCodeAt(0) + 1);
    const txt = prompt('Name and an optional label, e.g. "A req rises"', def);
    if (!txt || !txt.trim()) return;
    const [name, ...rest] = txt.trim().split(/\s+/);
    rcLines(`cursor ${name} ${t}${rest.length ? ' ' + rcq(rest.join(' ')) : ''}`);
  } });
  items.push({ label: sig ? `Comment on ${sig.split('.').pop()} here…` : 'Comment on the time axis here…', fn: () => {
    const txt = prompt('Comment (\\n for a new line)');
    if (txt) rcLines(`comment ${at} ${rcq(txt)}`);
  } });
  if (sig) items.push({ label: `Arrow from ${sig.split('.').pop()} here → click the target`, fn: () => { S.arrowFrom = { signal: sig, t }; toast('Click where the arrow points (Esc cancels)'); } });
  items.push(null);
  items.push({ label: 'Save view as .wvrc', fn: () => { location.href = '/api/export.wvrc'; } });
  items.push({ label: 'Load .wvrc…', fn: () => $('rcfile').click() });
  showMenu(e.clientX, e.clientY, items);
}

function finishArrow(x, y) {
  const i = rowAtY(y), a = S.arrowFrom;
  S.arrowFrom = null;
  if (i < 0 || isDiv(S.rows[i])) { toast('Point the arrow at a signal row'); draw(); return; }
  const label = prompt('Arrow label (optional)', '');
  if (label == null) { draw(); return; }
  rcLines(`arrow ${rcq(a.signal + '@' + a.t)} ${rcq(S.rows[i].name + '@' + snapT(x, y))}${label ? ' ' + rcq(label) : ''}`);
}

function jumpCursor(dir) {
  const ts = ((S.state && S.state.cursors) || []).map((c) => c.time).sort((a, b) => a - b);
  const now = S.cursor == null ? (dir > 0 ? -Infinity : Infinity) : S.cursor;
  const t = dir > 0 ? ts.find((x) => x > now) : ts.reverse().find((x) => x < now);
  if (t == null) { toast(ts.length ? 'No more named cursors that way' : 'No named cursors'); return; }
  ensureVisible(t); setCursor(t);
}

$('rcfile').addEventListener('change', async () => {
  const f = $('rcfile').files[0];
  if (!f) return;
  const text = await f.text();
  $('rcfile').value = '';
  const r = await api('/api/cmd', { op: 'rc', args: { text, origin: f.name }, source: 'rc' }).catch((e) => { toast(e.message); return null; });
  if (r) toast(r.result.warnings.length ? r.result.warnings.join('\n') : `Loaded ${f.name}`);
});

function drawSignal(sd, r, top, W, X, C) {
  const pts = sd.pts;
  const hi = top + 4, lo = top + ROW - 5, mid = top + ROW / 2;
  // skip to the first segment that reaches the view
  let s = 0, e = pts.length - 1;
  const v0 = S.view[0];
  while (s < e) { const m = (s + e + 1) >> 1; if (pts[m][0] <= v0) s = m; else e = m - 1; }
  ctx.lineWidth = 1;
  const dn = sd.dense;
  let dp = 0;
  for (let k = s; k < pts.length; k++) {
    let ta = pts[k][0];
    const tb = k + 1 < pts.length ? pts[k + 1][0] : sd.t1;
    // a point that opens a dense stretch carries the value at its end; draw
    // that value only after the stretch, the stretch itself as a block
    while (dp < dn.length && dn[dp][1] < ta) dp++;
    const inDense = dp < dn.length && dn[dp][0] <= ta && dn[dp][1] > ta;
    if (inDense) { ta = dn[dp][1]; if (ta >= tb) continue; }
    let xa = X(ta), xb = X(tb);
    if (xa > W) break;
    if (xb < 0) continue;
    xa = Math.max(xa, -2); xb = Math.min(xb, W + 2);
    const v = pts[k][1];
    if (v === '?') { // not fetched yet
      ctx.fillStyle = C.loading; ctx.fillRect(xa, hi, xb - xa, lo - hi);
      continue;
    }
    const isx = encIsX(v), isz = encIsZ(v);
    if (r.w === 1) {
      if (isx) { ctx.fillStyle = C.xfill; ctx.fillRect(xa, hi, xb - xa, lo - hi); ctx.strokeStyle = C.x; strokeLine(xa, hi, xb, hi); strokeLine(xa, lo, xb, lo); }
      else if (isz) { ctx.strokeStyle = C.z; strokeLine(xa, mid, xb, mid); }
      else {
        ctx.strokeStyle = C.wave;
        const y = v === '1' ? hi : lo;
        if (v === '1') { ctx.fillStyle = C.fill; ctx.fillRect(xa, hi, xb - xa, lo - hi); }
        strokeLine(xa, y, xb, y);
        if (!inDense && (k > s || ta > v0)) {
          const pv = k > 0 ? pts[k - 1][1] : v;
          if (pv !== v) { ctx.strokeStyle = C.wave; strokeLine(Math.round(xa) + 0.5, hi, Math.round(xa) + 0.5, lo, true); }
        }
      }
    } else {
      const col = isx ? C.x : isz ? C.z : C.bus;
      const c = Math.min(3, (xb - xa) / 2);
      if (isz) { ctx.strokeStyle = col; strokeLine(xa, mid, xb, mid); }
      else {
        ctx.beginPath();
        ctx.moveTo(xa, mid); ctx.lineTo(xa + c, hi); ctx.lineTo(xb - c, hi); ctx.lineTo(xb, mid);
        ctx.lineTo(xb - c, lo); ctx.lineTo(xa + c, lo); ctx.closePath();
        ctx.fillStyle = isx ? C.xfill : C.fill; ctx.fill();
        ctx.strokeStyle = col; ctx.stroke();
      }
      const room = xb - xa - 8;
      if (room > 10) {
        let txt = fmtEnc(v, r.w, r.radix);
        let tw = ctx.measureText(txt).width;
        if (tw > room) {
          const per = tw / txt.length;
          const keep = Math.floor(room / per) - 1;
          txt = keep > 0 ? txt.slice(0, keep) + '…' : '';
          tw = ctx.measureText(txt).width;
        }
        if (txt) {
          ctx.fillStyle = isx ? C.x : C.text; ctx.textAlign = 'left';
          // keep the label inside the visible part of the segment
          const left = Math.max(xa, 0) + 4, right = Math.min(xb, W) - 4 - tw;
          ctx.fillText(txt, Math.max(left, Math.min((xa + xb) / 2 - tw / 2, right)), mid + 0.5);
        }
      }
    }
  }
  // stretches with more changes than pixels: for a 1-bit signal the shade
  // says how much of the time it is 1, for a bus how busy it is
  ctx.fillStyle = C.wave;
  for (const [a, b, n, h] of dn) {
    const xa = X(a), xb = Math.max(X(b), xa + 1);
    if (xb < 0 || xa > W) continue;
    // a stretch narrower than two pixels is a short event (a one cycle
    // pulse seen from far away): draw it at full strength so it is not lost
    ctx.globalAlpha = xb - xa < 2 ? 1 : r.w === 1 ? 0.25 + 0.6 * h : 0.3 + 0.55 * Math.min(1, n / Math.max(1, (xb - xa) * 2));
    ctx.fillRect(xa, hi, Math.max(1, xb - xa), lo - hi);
  }
  ctx.globalAlpha = 1;
}

function strokeLine(x1, y1, x2, y2, exact) {
  ctx.beginPath();
  if (exact) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); }
  else { ctx.moveTo(x1, Math.round(y1) + 0.5); ctx.lineTo(x2, Math.round(y2) + 0.5); }
  ctx.stroke();
}

// ---------------------------------------------------------------------------
// View changes
// ---------------------------------------------------------------------------

function xToT(x) { return S.view[0] + x / canvasW() * (S.view[1] - S.view[0]); }

function setView(t0, t1, quiet) {
  const lo = S.meta ? S.meta.start : 0, hi = S.meta ? S.meta.end : 1;
  let span = Math.max(t1 - t0, 2);
  const full = (hi - lo) * 1.05 + 10;
  if (span > full) { span = full; t0 = lo - (full - (hi - lo)) / 2; }
  t0 = Math.max(lo - span * 0.5, Math.min(t0, hi - span * 0.5));
  S.view = [t0, t0 + span];
  requestData(); draw();
  if (!quiet) pushView();
}
function zoom(f, at) {
  const [a, b] = S.view;
  const c = at != null ? at : (S.cursor != null && S.cursor >= a && S.cursor <= b ? S.cursor : (a + b) / 2);
  setView(c - (c - a) * f, c + (b - c) * f);
}
function fit() { if (S.meta) setView(S.meta.start, S.meta.end); }
function ensureVisible(t) {
  const [a, b] = S.view, span = b - a;
  if (t < a + span * 0.02 || t > b - span * 0.02) setView(t - span / 2, t + span / 2);
}
function setCursor(t) {
  S.cursor = t; draw(); fetchValues();
  cmd('cursor', { time: t });
}
function setMarker(t) { S.marker = t; draw(); cmd('marker', { time: t }); }

async function edge(dir) {
  const name = sigRows().find((r) => S.selected.has(r.name))?.name;
  if (!name) { toast('Select a signal row first'); return; }
  const t0 = S.cursor != null ? S.cursor : S.view[0];
  const r = await api('/api/next_edge', { signal: name, t: t0, dir }).catch((e) => toast(e.message));
  if (!r || r.time == null) { toast(`No ${dir === 'next' ? 'later' : 'earlier'} change of ${name.split('.').pop()}`); return; }
  ensureVisible(r.time);
  setCursor(r.time);
}

async function search(dir) {
  const expr = $('find').value.trim();
  if (!expr) { $('find').focus(); return; }
  const res = await cmd('find', { expr, dir });
  $('find').classList.toggle('nohit', !!res && !res.found);
  if (res && !res.found) toast(`No ${dir === 'next' ? 'later' : 'earlier'} cycle where ${expr}`);
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function rowAtY(y) {
  const i = Math.floor((y - RULER + $('lists').scrollTop) / ROW);
  return y >= RULER && i >= 0 && i < S.rows.length ? i : -1;
}

function selectRow(i, e) {
  if (i < 0) return;
  const n = S.rows[i].name;
  if (e && e.shiftKey && S.anchor != null) {
    S.selected = new Set();
    const [lo, hi] = [Math.min(S.anchor, i), Math.max(S.anchor, i)];
    for (let k = lo; k <= hi; k++) S.selected.add(S.rows[k].name);
  } else if (e && (e.ctrlKey || e.metaKey)) { S.selected.has(n) ? S.selected.delete(n) : S.selected.add(n); S.anchor = i; }
  else { S.selected = new Set([n]); S.anchor = i; }
  renderRows(); pushSelect();
}

canvas.addEventListener('mousedown', (e) => {
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  if (S.arrowFrom && e.button === 0) { e.preventDefault(); finishArrow(x, y); return; }
  if (e.button === 1 || (e.button === 0 && e.shiftKey)) { e.preventDefault(); setMarker(snapT(x, y)); return; }
  if (e.button !== 0) return;
  const h = hitAt(x, y);
  if (h && h.box) { e.preventDefault(); S.cmove = { index: h.index, x0: x, y0: y, ox: h.ox, oy: h.oy, dx: h.ox, dy: h.oy, moved: false }; return; }
  S.drag = { x0: x, x1: x, y, moved: false };
});
canvas.addEventListener('mousemove', (e) => {
  if (!S.arrowFrom && !S.drag && !S.cmove) {
    const rect = canvas.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
    const h = hitAt(x, y);
    canvas.style.cursor = h && h.box ? 'move' : '';
    // where a click would put the cursor, when that is a transition of this row
    const s = y > RULER ? snapAt(x, y) : { kind: null };
    const hs = s.kind === 'edge' ? { t: s.t, row: rowAtY(y) } : null;
    if ((hs && (!S.hoverSnap || S.hoverSnap.t !== hs.t || S.hoverSnap.row !== hs.row)) || (!hs && S.hoverSnap)) { S.hoverSnap = hs; draw(); }
  }
  if (!S.arrowFrom) return;
  const rect = canvas.getBoundingClientRect();
  S.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  draw();
});
window.addEventListener('mousemove', (e) => {
  if (S.cmove) {
    const rect = canvas.getBoundingClientRect(), m = S.cmove;
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    m.dx = Math.round(m.ox + x - m.x0); m.dy = Math.round(m.oy + y - m.y0);
    if (Math.abs(x - m.x0) + Math.abs(y - m.y0) > 2) m.moved = true;
    draw();
    return;
  }
  if (!S.drag) return;
  const rect = canvas.getBoundingClientRect();
  S.drag.x1 = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
  if (Math.abs(S.drag.x1 - S.drag.x0) > 5) S.drag.moved = true;
  draw();
});
window.addEventListener('mouseup', (e) => {
  if (S.cmove) {
    const m = S.cmove;
    S.cmove = null;
    if (m.moved) {
      const c = S.state && S.state.comments[m.index];
      if (c) { c.dx = m.dx; c.dy = m.dy; }  // until the server's state comes back
      cmd('move_comment', { index: m.index, dx: m.dx, dy: m.dy });
    }
    draw();
    return;
  }
  const d = S.drag;
  if (!d) return;
  S.drag = null;
  if (d.moved) {
    const a = xToT(Math.min(d.x0, d.x1)), b = xToT(Math.max(d.x0, d.x1));
    setView(a, b);
  } else {
    const i = rowAtY(d.y);
    if (i >= 0 && !(e.ctrlKey || e.metaKey)) { if (!S.selected.has(S.rows[i].name) || S.selected.size > 1) selectRow(i, null); }
    else if (i >= 0) selectRow(i, e);
    setCursor(snapT(d.x0, d.y));
  }
  draw();
});
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); S.arrowFrom = null; markMenu(e); });
canvas.addEventListener('mouseleave', () => { if (S.hoverSnap) { S.hoverSnap = null; draw(); } });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  if (e.ctrlKey || e.metaKey) {
    const f = Math.pow(1.0018, e.deltaY);
    zoom(Math.max(0.2, Math.min(5, f)), xToT(e.clientX - rect.left));
  } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const dx = e.shiftKey ? e.deltaY || e.deltaX : e.deltaX;
    const dt = dx / canvasW() * (S.view[1] - S.view[0]);
    setView(S.view[0] + dt, S.view[1] + dt);
  } else {
    $('lists').scrollTop += e.deltaY;
  }
}, { passive: false });
$('lists').addEventListener('scroll', requestData);
window.addEventListener('resize', () => { requestData(); draw(); });

// names pane: select, reorder, drop from the signal list, context menu
const namesEl = $('names');
namesEl.addEventListener('click', (e) => {
  const r = e.target.closest('.r'); if (!r) return;
  // the first click re-renders the rows, so a dblclick event would land on a
  // detached element: count clicks here instead
  if (e.detail === 2) { const row = S.rows[+r.dataset.i]; if (isDiv(row)) renameDivider(+r.dataset.i); else traceSignal(row.name, e.shiftKey); return; }
  selectRow(+r.dataset.i, e);
});
namesEl.addEventListener('dragstart', (e) => {
  const r = e.target.closest('.r'); if (!r) return;
  const i = +r.dataset.i;
  if (!S.selected.has(S.rows[i].name)) selectRow(i, null);
  e.dataTransfer.setData('text/x-wv-rows', '1');
  e.dataTransfer.effectAllowed = 'move';
});
function dropIndex(e) {
  const r = e.target.closest('.r');
  if (!r || r.dataset.i == null) return S.rows.length;
  const box = r.getBoundingClientRect();
  return +r.dataset.i + (e.clientY > box.top + box.height / 2 ? 1 : 0);
}
function clearDropMarks() { namesEl.querySelectorAll('.dropbefore,.dropafter').forEach((x) => x.classList.remove('dropbefore', 'dropafter')); }
$('lists').addEventListener('dragover', (e) => {
  e.preventDefault();
  clearDropMarks();
  const i = dropIndex(e);
  const rows = namesEl.querySelectorAll('.r');
  if (i < rows.length) rows[i]?.classList.add('dropbefore'); else rows[rows.length - 1]?.classList.add('dropafter');
});
$('lists').addEventListener('dragleave', clearDropMarks);
$('lists').addEventListener('drop', (e) => {
  e.preventDefault(); clearDropMarks();
  const i = dropIndex(e);
  const sigs = e.dataTransfer.getData('text/x-wv-signals');
  if (sigs) { addRows(JSON.parse(sigs), i); return; }
  if (e.dataTransfer.getData('text/x-wv-rows')) {
    const moving = S.rows.filter((r) => S.selected.has(r.name));
    const before = S.rows.slice(0, i).filter((r) => !S.selected.has(r.name)).length;
    const rest = S.rows.filter((r) => !S.selected.has(r.name));
    rest.splice(before, 0, ...moving);
    S.rows = rest;
    renderRows(); pushRows();
  }
});
$('wavebox').addEventListener('dragover', (e) => e.preventDefault());
$('wavebox').addEventListener('drop', (e) => {
  e.preventDefault();
  const sigs = e.dataTransfer.getData('text/x-wv-signals');
  if (sigs) addRows(JSON.parse(sigs));
});

namesEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const r = e.target.closest('.r'); if (!r) return;
  const i = +r.dataset.i;
  if (!S.selected.has(S.rows[i].name)) selectRow(i, null);
  const add = [
    { label: 'Insert divider above…', fn: () => insertDivider(i, 'line') },
    { label: 'Insert blank row above', fn: () => insertDivider(i, 'blank') },
  ];
  if (isDiv(S.rows[i])) {
    showMenu(e.clientX, e.clientY, [
      ...(S.rows[i].div === 'blank' ? [] : [{ label: 'Rename divider…', fn: () => renameDivider(i) }]),
      ...add, null,
      { label: 'Remove', fn: removeSelected },
    ]);
    return;
  }
  const cur = S.rows[i].radix;
  const radix = (k, label) => ({ label, check: cur === k, fn: () => setRadix(k) });
  showMenu(e.clientX, e.clientY, [
    radix('hex', 'Hex'), radix('dec', 'Decimal'), radix('sdec', 'Signed decimal'), radix('bin', 'Binary'), radix('oct', 'Octal'),
    null,
    { label: 'Show in hierarchy  (g)', fn: () => revealInTree(S.rows[i].name) },
    ...add,
    null,
    { label: 'Next edge  →', fn: () => edge('next') },
    { label: 'Previous edge  ←', fn: () => edge('prev') },
    { label: 'Search where this changes', fn: () => { $('find').value = `changed(${braced(S.rows[i].name)})`; search('next'); } },
    null,
    { label: 'Ask AI about this signal…', fn: () => openAsk(`What is ${S.rows[i].name} doing around the cursor?`) },
    { label: 'Copy full name', fn: () => navigator.clipboard?.writeText(S.rows[i].name) },
    { label: 'Remove', fn: removeSelected },
  ]);
});
// dividers and blank rows: GTKWave's comment traces
function insertDivider(i, kind) {
  let label = '';
  if (kind !== 'blank') { label = prompt('Divider label (optional)', ''); if (label == null) return; }
  const used = new Set(S.rows.map((r) => r.name));
  let k = 1;
  while (used.has('@div:' + k)) k++;
  S.rows.splice(i == null ? S.rows.length : i, 0, { name: '@div:' + k, div: kind === 'blank' ? 'blank' : 'line', label: label.trim() });
  renderRows(); pushRows();
}
function renameDivider(i) {
  const r = S.rows[i];
  if (!r || r.div !== 'line') return;
  const label = prompt('Divider label', r.label);
  if (label == null) return;
  r.label = label.trim();
  renderRows(); pushRows();
}

// the scope a signal is in, opened and chosen in the hierarchy tree, with the signal picked in the list
function revealInTree(name) {
  if (!name || name.startsWith('@div:')) { toast('Select a signal row first'); return; }
  const scope = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';
  const node = findNode(scope);
  if (!node) { toast(`${scope} is not in the hierarchy`); return; }
  for (let n = TREE, parts = scope ? scope.split('.') : [], k = 0; k < parts.length; k++) { n = n.kids.get(parts[k]); n.open = k < parts.length - 1 ? true : n.open; }
  S.scope = scope || null;
  $('filter').value = '';
  S.pick = new Set([name]);
  renderTree(); renderSigList();
  $('tree').querySelector('.tnode.on')?.scrollIntoView({ block: 'center' });
  $('siglist').querySelector('.sig.on')?.scrollIntoView({ block: 'center' });
}

function braced(n) { return /^[A-Za-z_][\w.]*$/.test(n) ? n : `{${n}}`; }

function showMenu(x, y, items) {
  const m = $('menu');
  m.textContent = '';
  for (const it of items) {
    const d = document.createElement('div');
    if (!it) d.className = 'sep';
    else { d.textContent = it.label; if (it.check) d.className = 'chk'; d.onclick = () => { m.hidden = true; it.fn(); }; }
    m.appendChild(d);
  }
  m.hidden = false;
  m.style.left = Math.min(x, innerWidth - 220) + 'px';
  m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + 'px';
}
window.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) $('menu').hidden = true; });

function setRadix(k) {
  for (const r of S.rows) if (S.selected.has(r.name) && !r.div) r.radix = k;
  renderRows(); pushRows();
}
function removeSelected() {
  if (!S.selected.size) return;
  S.rows = S.rows.filter((r) => !S.selected.has(r.name));
  S.selected.clear();
  renderRows(); pushRows(); pushSelect(); requestData();
}
function moveSel(dir) {
  const idx = S.rows.map((r, i) => (S.selected.has(r.name) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return;
  if (dir < 0 && idx[0] === 0) return;
  if (dir > 0 && idx[idx.length - 1] === S.rows.length - 1) return;
  const order = dir < 0 ? idx : idx.slice().reverse();
  for (const i of order) { const j = i + dir; [S.rows[i], S.rows[j]] = [S.rows[j], S.rows[i]]; }
  renderRows(); pushRows();
}

document.addEventListener('keydown', (e) => {
  if ($('opendlg').open) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); showOpen(); return; }
  const inField = e.target.matches('input, textarea');
  if (e.key === 'Escape') {
    $('menu').hidden = true;
    if (S.arrowFrom) { S.arrowFrom = null; draw(); return; }
    if (inField) { e.target.blur(); return; }
    S.selected.clear(); renderRows(); pushSelect(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('find').focus(); $('find').select(); return; }
  if (inField) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); S.selected = new Set(S.rows.map((r) => r.name)); renderRows(); pushSelect(); return; }
  if (e.ctrlKey || e.metaKey) return;
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && SRC.open) { e.preventDefault(); srcHist(e.key === 'ArrowLeft' ? -1 : 1); return; }
  const k = e.key;
  const sel = () => S.rows.findIndex((r) => S.selected.has(r.name));
  switch (k) {
    case 'f': case 'F': fit(); break;
    case 'z': zoom(2); break;
    case 'Z': case '+': case '=': zoom(0.5); break;
    case '-': case '_': zoom(2); break;
    case 'ArrowLeft': e.preventDefault(); S.selected.size ? edge('prev') : setView(S.view[0] - (S.view[1] - S.view[0]) * 0.1, S.view[1] - (S.view[1] - S.view[0]) * 0.1); break;
    case 'ArrowRight': e.preventDefault(); S.selected.size ? edge('next') : setView(S.view[0] + (S.view[1] - S.view[0]) * 0.1, S.view[1] + (S.view[1] - S.view[0]) * 0.1); break;
    case 'ArrowUp': e.preventDefault(); if (e.altKey) moveSel(-1); else selectRow(Math.max(0, sel() - 1), e.shiftKey ? e : null); break;
    case 'ArrowDown': e.preventDefault(); if (e.altKey) moveSel(1); else selectRow(Math.min(S.rows.length - 1, sel() < 0 ? 0 : sel() + 1), e.shiftKey ? e : null); break;
    case 'n': search('next'); break;
    case 'N': search('prev'); break;
    case 'c': if (S.cursor != null) setView(S.cursor - (S.view[1] - S.view[0]) / 2, S.cursor + (S.view[1] - S.view[0]) / 2); break;
    case 'm': if (S.cursor != null) setMarker(S.cursor); break;
    case ']': jumpCursor(1); break;
    case '[': jumpCursor(-1); break;
    case 'Delete': case 'Backspace': removeSelected(); break;
    case 'h': setRadix('hex'); break;
    case 'd': setRadix('dec'); break;
    case 's': setRadix('sdec'); break;
    case 'b': setRadix('bin'); break;
    case 'o': setRadix('oct'); break;
    case '/': e.preventDefault(); $('find').focus(); break;
    case 'a': openAsk(); break;
    case 'S': $('b-src').click(); break;
    case 'g': revealInTree(sigRows().find((r) => S.selected.has(r.name))?.name); break;
    case '|': { const i = S.rows.map((r, k) => (S.selected.has(r.name) ? k : -1)).filter((k) => k >= 0).pop(); insertDivider(i == null ? undefined : i + 1, 'line'); break; }
    case 'D': $('b-diag').click(); break;
    case '?': $('helpdlg').showModal(); break;
    default: return;
  }
});

$('find').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); search(e.shiftKey ? 'prev' : 'next'); }
});
$('find').addEventListener('input', () => $('find').classList.remove('nohit'));
let filterTimer = null;
$('filter').addEventListener('input', () => {
  S.pick.clear();
  clearTimeout(filterTimer);
  // a huge dump's names are searched on the server: once typing pauses, not per keystroke
  if (S.lazy) filterTimer = setTimeout(renderSigList, 300); else renderSigList();
});
$('filter').addEventListener('keydown', (e) => { if (e.key === 'Enter') addRows(listed.slice(0, 200).map((x) => x[0])); });

$('b-fit').onclick = fit;
$('b-zin').onclick = () => zoom(0.5);
$('b-zout').onclick = () => zoom(2);
$('b-prev').onclick = () => edge('prev');
$('b-next').onclick = () => edge('next');
$('b-append').onclick = () => addRows(pickOrder());
$('b-insert').onclick = () => {
  const i = S.rows.map((r, k) => (S.selected.has(r.name) ? k : -1)).filter((k) => k >= 0).pop();
  addRows(pickOrder(), i == null ? undefined : i + 1);
};
$('b-replace').onclick = () => {
  const i = S.rows.findIndex((r) => S.selected.has(r.name));
  const names = pickOrder();
  if (i < 0 || !names.length) { addRows(names); return; }
  S.rows = S.rows.filter((r) => !S.selected.has(r.name));
  S.selected.clear();
  addRows(names, Math.min(i, S.rows.length));
};
function pickOrder() { return listed.map((x) => x[0]).filter((n) => S.pick.has(n)); }
$('b-theme').onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('wv-theme', root.dataset.theme); } catch (e) { /* ignore */ }
  readColors(); draw();
};
$('b-help').onclick = () => $('helpdlg').showModal();
$('note-x').onclick = () => cmd('note', { text: null });

function openAsk(text) {
  $('ask-text').value = text || '';
  $('askdlg').showModal();
  $('ask-text').focus();
}
$('b-ask').onclick = () => openAsk();
$('askdlg').addEventListener('close', async () => {
  if ($('askdlg').returnValue !== 'send') return;
  const text = $('ask-text').value.trim();
  if (!text) return;
  const listening = S.state && S.state.listeners > 0;
  const r = await cmd('ask', { text });
  if (r) toast(listening ? 'Sent. The agent is listening.' : 'Sent. No agent is listening now; it will get it from `periscope.py inbox`.');
});
$('ask-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('askdlg').close('send'); }
});

// resizable hierarchy pane
$('split').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const x0 = e.clientX, w0 = $('sst').offsetWidth;
  const mv = (ev) => { document.documentElement.style.setProperty('--sst-w', Math.max(120, w0 + ev.clientX - x0) + 'px'); draw(); };
  const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); requestData(); };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
});


// ---------------------------------------------------------------------------
// Source pane: the RTL of a scope with the value of every signal at the
// cursor next to it (active annotation), and driver / load tracing that
// follows instance ports down and input ports up, like Verdi's nTrace.
// ---------------------------------------------------------------------------

const SRC = { open: false, scope: null, view: null, line: null, hist: [], hpos: -1, cache: new Map(), sel: null, trace: null };
const KW_RE = /\b(module|endmodule|input|output|inout|logic|wire|reg|bit|int|integer|genvar|localparam|parameter|typedef|struct|union|enum|packed|assign|always|always_ff|always_comb|always_latch|initial|begin|end|if|else|case|casez|casex|unique|priority|endcase|default|for|foreach|generate|endgenerate|function|endfunction|task|endtask|return|automatic|posedge|negedge|or|import|signed|unsigned|interface|endinterface|package|endpackage)\b/g;
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function showSrcPane(on) {
  SRC.open = on;
  $('srcpane').hidden = !on;
  $('hsplit').hidden = !on;
  $('b-src').classList.toggle('primary', on);
  requestData(); draw();
}

async function srcView(scope, file) {
  // file: one of the module's `include files instead of its own
  const key = scope + (file ? '\u0000' + file : '');
  let v = SRC.cache.get(key);
  if (!v || v.gen !== gen()) {
    v = await api('/api/src/view?scope=' + encodeURIComponent(scope) + (file ? '&file=' + encodeURIComponent(file) : ''));
    v.gen = gen();
    SRC.cache.set(key, v);
  }
  return v;
}

async function srcOpen(scope, line, opts) {
  opts = opts || {};
  if ($('diagdlg').open) $('diagdlg').close();  // the source pane is behind the diagram
  let v;
  try {
    v = await srcView(scope, opts.file);
    // a place in an `include file of the module: that file, whole
    if (!opts.file && v.files && v.files.length > 1 && opts.fileOf) {
      const f = opts.fileOf;
      if (f !== v.file && v.files.includes(f)) v = await srcView(scope, f);
    }
  } catch (e) { toast(e.message); return false; }
  const same = SRC.view === v;
  SRC.view = v; SRC.scope = scope; SRC.line = line || v.start;
  if (opts.sel !== undefined) SRC.sel = opts.sel;
  if (!opts.noHist) {
    SRC.hist = SRC.hist.slice(0, SRC.hpos + 1);
    const top = SRC.hist[SRC.hpos];
    if (!top || top.scope !== scope || top.line !== SRC.line || top.file !== v.file) { SRC.hist.push({ scope, line: SRC.line, sel: SRC.sel, file: v.file }); SRC.hpos = SRC.hist.length - 1; }
  }
  if (!SRC.open) showSrcPane(true);
  if (!same) renderCode(); else markLines();
  scrollToLine(SRC.line);
  renderCrumbs();
  srcAnnot();
  if (!opts.quiet) cmd('source', { scope, line: SRC.line, name: SRC.sel, kind: opts.kind || null, file: v.file });
  return true;
}

function renderCrumbs() {
  const box = $('src-crumbs');
  box.textContent = '';
  const comps = SRC.scope.split('.');
  comps.forEach((c, i) => {
    if (i) box.append('.');
    const a = document.createElement('a');
    a.textContent = c;
    const sc = comps.slice(0, i + 1).join('.');
    a.onclick = () => srcOpen(sc, null);
    a.title = 'Open ' + sc;
    box.append(a);
  });
  const m = document.createElement('span'); m.className = 'mod'; m.textContent = '(' + SRC.view.module + ')';
  box.append(m);
  $('src-file').textContent = `${SRC.view.file}:${SRC.line}`;
  $('src-back').disabled = SRC.hpos <= 0;
  $('src-fwd').disabled = SRC.hpos >= SRC.hist.length - 1;
}

function renderCode() {
  const v = SRC.view;
  const lines = v.text.split('\n');
  const byLine = new Map();
  for (const id of v.idents) { if (!byLine.has(id[0])) byLine.set(id[0], []); byLine.get(id[0]).push(id); }
  let inBlock = false;
  const html = [];
  const deco = (frag) => {
    // comments and keywords in the text between identifiers
    let out = '', rest = frag;
    while (rest) {
      if (inBlock) {
        const e = rest.indexOf('*/');
        if (e < 0) { out += `<span class="cm">${esc(rest)}</span>`; return out; }
        out += `<span class="cm">${esc(rest.slice(0, e + 2))}</span>`; rest = rest.slice(e + 2); inBlock = false; continue;
      }
      const lc = rest.indexOf('//'), bc = rest.indexOf('/*');
      const cut = [lc, bc].filter((x) => x >= 0).sort((a, b) => a - b)[0];
      const code = cut === undefined ? rest : rest.slice(0, cut);
      out += esc(code).replace(KW_RE, '<span class="kw">$1</span>').replace(/(\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_?]+|\b\d+\b)/g, '<span class="nm">$1</span>');
      if (cut === undefined) return out;
      rest = rest.slice(cut);
      if (cut === lc && (bc < 0 || lc < bc)) { out += `<span class="cm">${esc(rest)}</span>`; return out; }
      inBlock = true;
    }
    return out;
  };
  lines.forEach((text, i) => {
    const ln = i + 1;
    const ids = (byLine.get(ln) || []).sort((a, b) => a[1] - b[1]);
    let pos = 0, body = '';
    for (const [, col, name, kind] of ids) {
      if (col < pos) continue;
      body += deco(text.slice(pos, col));
      const mapped = v.signals[name] ? ' m' : '';
      body += `<span class="id k-${kind}${mapped}" data-n="${esc(name)}" data-k="${kind}">${esc(name)}</span>`;
      if (mapped) body += `<span class="ann" data-n="${esc(name)}" data-p="${esc(memberPath(text.slice(col + name.length)))}"></span>`;
      pos = col + name.length;
    }
    body += deco(text.slice(pos));
    const out = ln < v.start || ln > v.end ? ' out' : '';
    html.push(`<div class="ln${out}" data-l="${ln}"><span class="no">${ln}</span><span class="tx">${body || ' '}</span></div>`);
  });
  $('code').innerHTML = html.join('');
  markLines();
  if (SF.q) srcFindApply(false);
}

// -- find in the file shown: marks every match, Enter walks them
const SF = { q: '', hits: [], cur: -1 };
function srcFindApply(jump) {
  const code = $('code');
  for (const m of code.querySelectorAll('mark.fm')) m.replaceWith(document.createTextNode(m.textContent));
  SF.hits = []; SF.cur = -1;
  const q = SF.q;
  if (!q) { $('src-find-n').textContent = ''; return; }
  const fold = q === q.toLowerCase();  // all lower case: match any case
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!n.parentElement.classList.contains('no')) nodes.push(n);
  for (const n of nodes) {
    n.parentElement.normalize();
    const text = n.nodeValue, hay = fold ? text.toLowerCase() : text;
    let i = hay.indexOf(q);
    if (i < 0) continue;
    const frag = document.createDocumentFragment();
    let pos = 0;
    while (i >= 0) {
      if (i > pos) frag.append(text.slice(pos, i));
      const mark = document.createElement('mark'); mark.className = 'fm'; mark.textContent = text.slice(i, i + q.length);
      frag.append(mark);
      SF.hits.push({ el: mark, line: +(mark.closest('.ln') || n.parentElement.closest('.ln') || { dataset: {} }).dataset.l || 0 });
      pos = i + q.length;
      i = hay.indexOf(q, pos);
    }
    if (pos < text.length) frag.append(text.slice(pos));
    n.replaceWith(frag);
  }
  for (const h of SF.hits) h.line = +(h.el.closest('.ln') || { dataset: { l: 0 } }).dataset.l;
  if (!SF.hits.length) { $('src-find-n').textContent = 'no match'; return; }
  if (jump) {
    // the first match at or after the current line
    const at = SF.hits.findIndex((h) => h.line >= (SRC.line || 1));
    srcFindGo(0, at >= 0 ? at : 0);
  } else $('src-find-n').textContent = `${SF.hits.length}`;
}
function srcFindGo(dir, to) {
  if (!SF.hits.length) { if (SF.q) $('src-find-n').textContent = 'no match'; return; }
  const n = SF.hits.length;
  SF.cur = to !== undefined ? to : (SF.cur + dir + n) % n;
  $('code').querySelectorAll('mark.fm.cur').forEach((m) => m.classList.remove('cur'));
  const h = SF.hits[SF.cur];
  h.el.classList.add('cur');
  const box = $('code');
  const top = h.el.closest('.ln').offsetTop - box.clientHeight / 3;
  box.scrollTop = Math.max(0, top);
  $('src-find-n').textContent = `${SF.cur + 1}/${n}`;
}
$('src-find').addEventListener('input', () => { SF.q = $('src-find').value; srcFindApply(true); });
$('src-find').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); srcFindGo(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); $('src-find').value = ''; SF.q = ''; srcFindApply(false); $('code').focus(); }
  e.stopPropagation();
});
$('srcpane').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && e.target !== $('src-find')) { e.preventDefault(); e.stopPropagation(); $('src-find').focus(); $('src-find').select(); }
}, true);

function markLines() {
  const code = $('code');
  code.querySelectorAll('.ln.cur').forEach((e) => e.classList.remove('cur'));
  const el = code.querySelector(`.ln[data-l="${SRC.line}"]`);
  if (el) el.classList.add('cur');
  code.querySelectorAll('.id.sel').forEach((e) => e.classList.remove('sel'));
  if (SRC.sel) code.querySelectorAll(`.id[data-n="${CSS.escape(SRC.sel)}"]`).forEach((e) => e.classList.add('sel'));
}

function scrollToLine(line) {
  const el = $('code').querySelector(`.ln[data-l="${line}"]`);
  if (!el) return;
  const box = $('code');
  const top = el.offsetTop - box.clientHeight / 3;
  box.scrollTop = Math.max(0, top);
}

// active annotation: values at the cursor; a value that changed at this
// clock edge is highlighted
let annTimer = null;
// the member path right after an identifier: ".rn.uop.pc" -> "rn.uop.pc",
// "[2].valid" -> "[2].valid"; an index that is not a number (a genvar in a
// generate loop) is every element: "[w_idx].valid" -> "[*].valid"; a part
// select ([0 +: BW]) ends it (same as the server)
function memberPath(rest) {
  const re = /^\s*(?:\.\s*([A-Za-z_]\w*)|\[([^\[\]:]*)\])/;
  let out = '', m;
  while ((m = re.exec(rest))) {
    if (m[1]) out += out ? '.' + m[1] : m[1];
    else {
      const ix = m[2].trim();
      if (!ix) break;
      out += /^\d+$/.test(ix) ? `[${ix}]` : '[*]';
    }
    rest = rest.slice(m[0].length);
  }
  return out;
}
// what a dump name has after the identifier: tb.u.x.rn.valid, x -> rn.valid
function memberTail(full, name) {
  const m = new RegExp('\\.' + name.replace(/[$]/g, '\\$') + '(?=$|[.[])').exec(full);
  return m ? full.slice(m.index + m[0].length).replace(/^\./, '') : '';
}
// a dump name's tail against a member path: null, or the element numbers that
// [*] stood for and what is left inside the member ("[1].valid" vs "[*]" -> {idx: [1], rest: "valid"})
function memberMatch(tail, p) {
  const src = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\[\\\*\\\]/g, '\\[(\\d+)\\]');
  const m = new RegExp('^' + src + '(?=$|[.[])').exec(tail);
  return m ? { idx: m.slice(1), rest: tail.slice(m[0].length).replace(/^\./, '') } : null;
}
const memberIn = (tail, p) => !!memberMatch(tail, p);

// the dump names one occurrence shows: those of its member (x.op1) when the
// dump has them, else the whole identifier
function annNames(name, path) {
  const all = SRC.view.signals[name] || [];
  if (path) {
    const hit = all.filter((n) => memberIn(memberTail(n, name), path));
    if (hit.length) return { names: hit, path };
  }
  return { names: all, path: '' };
}

function srcAnnot() {
  clearTimeout(annTimer);
  annTimer = setTimeout(async () => {
    if (!SRC.open || !SRC.view) return;
    const code = $('code');
    const on = $('src-ann').checked;
    code.querySelectorAll('.ann').forEach((e) => { e.hidden = !on || S.cursor == null; });
    if (!on || S.cursor == null) { annLayout(); return; }
    const v = SRC.view;
    // one entry per identifier and member path shown in the file
    const keys = new Map();
    code.querySelectorAll('.ann').forEach((e) => {
      const k = e.dataset.n + '\u0000' + (e.dataset.p || '');
      if (!keys.has(k)) keys.set(k, annNames(e.dataset.n, e.dataset.p || ''));
    });
    const want = new Set();
    for (const { names } of keys.values()) for (const n of names.slice(0, 8)) want.add(n);
    if (!want.size) return;
    const ci = clockInfo();
    const tPrev = S.cursor - (ci && ci.period ? ci.period : 1);
    let now, before;
    try {
      [now, before] = await Promise.all([
        api('/api/values', { signals: [...want], t: S.cursor }),
        api('/api/values', { signals: [...want], t: tPrev }),
      ]);
    } catch (e) { return; }
    const params = new Set(v.idents.filter((i) => i[3] === 'param').map((i) => i[2]));
    const out = new Map();
    for (const [k, { names, path }] of keys) {
      const name = k.split('\u0000')[0];
      const parts = [];
      let chg = false, xx = false;
      for (const n of names.slice(0, 8)) {
        const bits = now.values[n];
        if (bits == null) continue;
        // what is left after the member the code names: [0], .valid, gen_x[1]...
        let tail = memberTail(n, name);
        if (path) {
          // keep only what the code does not say: the element a genvar picks, and fields inside the member
          const mm = memberMatch(tail, path);
          const ix = mm ? mm.idx.map((i) => `[${i}]`).join('') : '';
          tail = mm ? ix + (mm.rest ? (ix && !mm.rest.startsWith('[') ? '.' : '') + mm.rest : '') : tail;
        }
        // parameters read better in decimal
        parts.push((tail ? tail + '=' : '') + fmtVal(bits, bits.length, params.has(name) ? 'dec' : 'hex'));
        if (before.values[n] !== bits) chg = true;
        if (/[xz]/.test(bits)) xx = true;
      }
      if (names.length > 8) parts.push('…');
      let t = parts.join(' ');
      if (t.length > 48) t = t.slice(0, 47) + '…';
      out.set(k, { t, chg, xx });
    }
    code.querySelectorAll('.ann').forEach((e) => {
      const r = out.get(e.dataset.n + '\u0000' + (e.dataset.p || '')) || { t: '' };
      e.textContent = r.t;
      e.className = 'ann' + (r.xx ? ' x' : r.chg ? ' chg' : '');
    });
    annLayout();
  }, 40);
}

// "below": each value sits under the start of its signal. Values that would
// overlap on one line go to the next lane down, and the line grows to hold them.
const ANN_LANE = 14;
function annPos() { try { return localStorage.getItem('wv-ann-pos') || 'below'; } catch (e) { return 'below'; } }
function annLayout() {
  const code = $('code');
  const below = annPos() === 'below';
  code.classList.toggle('ann-below', below);
  for (const ln of code.querySelectorAll('.ln')) {
    const anns = [...ln.querySelectorAll('.ann')];
    if (!anns.length) continue;
    if (!below) {
      ln.style.paddingBottom = '';
      for (const a of anns) { a.style.left = ''; a.style.top = ''; }
      continue;
    }
    const lanes = [];  // right edge of the last value in each lane
    for (const a of anns) {
      if (a.hidden || !a.textContent) continue;
      const x = a.previousElementSibling.offsetLeft;
      let k = lanes.findIndex((r) => r <= x);
      if (k < 0) { k = lanes.length; lanes.push(0); }
      a.style.left = x + 'px';
      a.style.top = (18 + k * ANN_LANE) + 'px';
      lanes[k] = x + a.offsetWidth + 6;
    }
    ln.style.paddingBottom = lanes.length ? (lanes.length * ANN_LANE + 2) + 'px' : '';
  }
}

// tracing
function kindLabel(r) {
  return { always_ff: 'ff', comb: 'comb', assign: 'assign', init: 'init', read: 'read', port_output: 'inst out',
    port_input: 'inst in', port_inout: 'inst io', parent_conn: 'parent', decl: 'decl', port: 'port' }[r.kind] || r.kind;
}

function childScope(r) {
  // the dump scope of the instance a port connection goes into
  const kids = SRC.cache.get(r.scope)?.children?.[r.instance];
  return kids && kids.length ? kids[0] : r.child_scope;
}

async function traceFrom(scope, name, loads, hops) {
  hops = hops || [];
  let res;
  try {
    res = await api(`/api/src/trace?scope=${encodeURIComponent(scope)}&name=${encodeURIComponent(name)}&loads=${loads ? 1 : 0}`);
  } catch (e) { toast(e.message); return; }
  // follow single port hops automatically when tracing drivers: into the
  // instance that drives it, or up to the parent that feeds an input
  if (!loads && res.length === 1 && hops.length < 12) {
    const r = res[0];
    if (r.kind === 'port_output' || r.kind === 'port_inout') {
      await srcView(r.scope).catch(() => null);
      const child = childScope(r);
      if (child) { hops.push(`${r.instance}.${r.port}`); return traceFrom(child, r.port, false, hops); }
    }
    if (r.kind === 'parent_conn' && r.signal && r.signals.length === 1) {
      hops.push(`↑ ${r.scope.split('.').pop()}.${r.signal}`);
      return traceFrom(r.scope, r.signal, false, hops);
    }
  }
  SRC.trace = { scope, name, loads, res, hops };
  renderTrace();
  if (res.length) await gotoTrace(0);
  else {
    // nothing drives it in the sources (a tb input, a constant, a bad index): show the declaration
    toast(`No ${loads ? 'loads' : 'drivers'} of ${name} found in the source`);
    await srcOpen(scope, null, { sel: name });
    const decl = SRC.view && $('code').querySelector(`.id[data-n="${CSS.escape(name)}"]`);
    if (decl) { SRC.line = +decl.closest('.ln').dataset.l; markLines(); scrollToLine(SRC.line); renderCrumbs(); }
  }
}

function renderTrace() {
  const t = SRC.trace, box = $('tracelist');
  box.hidden = !t;
  if (!t) return;
  box.textContent = '';
  const h = document.createElement('div'); h.className = 'th';
  h.textContent = `${t.loads ? 'Loads' : 'Drivers'} of ${t.name} (${t.res.length})`;
  box.append(h);
  for (const hop of t.hops) { const d = document.createElement('div'); d.className = 'hop'; d.textContent = 'via ' + hop; box.append(d); }
  t.res.forEach((r, i) => {
    const d = document.createElement('div');
    d.className = 'ti' + (i === t.cur ? ' on' : '');
    const where = r.instance ? `${r.instance}.${r.port}` : r.signal;
    d.innerHTML = `<span class="k">${kindLabel(r)}</span>${esc(r.file.split('/').pop())}:${r.line}<span class="w">${esc(r.scope === t.scope ? where || '' : r.scope.split('.').slice(-2).join('.') + ' ' + (where || ''))}</span>`;
    d.title = `${r.file}:${r.line}  in ${r.scope}`;
    d.onclick = () => gotoTrace(i);
    d.ondblclick = () => {
      // go one step further from this place
      if (r.kind.startsWith('port_') && !t.loads) { const c = childScope(r); if (c) traceFrom(c, r.port, false, [...t.hops, `${r.instance}.${r.port}`]); }
      else if (r.kind === 'port_input' && t.loads) { const c = childScope(r); if (c) traceFrom(c, r.port, true); }
      else if (r.kind === 'parent_conn' && r.signal) traceFrom(r.scope, r.signal, t.loads);
    };
    box.append(d);
  });
}

async function gotoTrace(i) {
  const t = SRC.trace;
  t.cur = i;
  const r = t.res[i];
  const sel = r.kind === 'parent_conn' ? r.signal : (r.kind.startsWith('port_') ? r.signal : r.signal || t.name);
  await srcOpen(r.scope, r.line, { sel, kind: t.loads ? 'loads' : 'drivers', fileOf: r.file });
  renderTrace();
}

async function traceSignal(full, loads) {
  let info;
  try { info = await api('/api/src/signal?name=' + encodeURIComponent(full)); } catch (e) { toast(e.message); return; }
  await srcView(info.scope).catch(() => null);
  traceFrom(info.scope, info.signal, loads);
}

function srcSignalNames(name) {
  const v = SRC.view;
  return (v && v.signals[name]) || [];
}

// the member an identifier in the code is read through (x.op1 -> "op1"), from its value box
function idPath(id) {
  const a = id && id.nextElementSibling;
  return a && a.classList.contains('ann') ? a.dataset.p || '' : '';
}
function addFromSource(name, path) {
  const names = (path ? annNames(name, path).names : srcSignalNames(name)).slice(0, 64);
  if (!names.length) { toast(`${name} is not in the dump`); return; }
  const have = new Set(S.rows.map((r) => r.name));
  const fresh = names.filter((n) => !have.has(n));
  addRows(fresh);
  // select the rows and bring them into view: appended at the end of a long list they are off screen
  S.selected = new Set(names);
  S.anchor = S.rows.findIndex((r) => S.selected.has(r.name));
  renderRows(); pushSelect();
  scrollRowIntoView(S.anchor);
  toast(fresh.length ? `Added ${fresh.length} signal${fresh.length > 1 ? 's' : ''}` + (fresh.length < names.length ? `, ${names.length - fresh.length} already shown` : '')
    : `${name} is already in the waveform (selected)`);
}
function scrollRowIntoView(i) {
  if (i == null || i < 0) return;
  const box = $('lists'), H = box.clientHeight;
  const y = i * ROW;
  if (y < box.scrollTop || y + ROW > box.scrollTop + H - RULER) box.scrollTop = Math.max(0, y - H / 3);
}

async function enterInstance(inst) {
  const v = SRC.view;
  const kids = v.children[inst];
  if (!kids || !kids.length) { toast(`${inst} has no signals in the dump`); return; }
  if (kids.length === 1) { await srcOpen(kids[0], null); return; }
  SRC.trace = { scope: SRC.scope, name: inst, loads: false, hops: [], res: [] };
  const box = $('tracelist'); box.hidden = false; box.textContent = '';
  const h = document.createElement('div'); h.className = 'th'; h.textContent = `${inst}: ${kids.length} instances`; box.append(h);
  for (const k of kids) {
    const d = document.createElement('div'); d.className = 'ti'; d.textContent = k.slice(SRC.scope.length + 1);
    d.onclick = () => srcOpen(k, null); box.append(d);
  }
}

const codeEl = $('code');
// the identifier a click is on; a value box (active annotation) stands for the identifier it belongs to
function srcIdAt(target) {
  const a = target.closest('.ann');
  if (a) return a.previousElementSibling && a.previousElementSibling.classList.contains('id') ? a.previousElementSibling : null;
  return target.closest('.id');
}
codeEl.addEventListener('click', (e) => {
  const id = srcIdAt(e.target); if (!id) return;
  const name = id.dataset.n;
  if (e.ctrlKey || e.metaKey) { if (id.dataset.k === 'signal') addFromSource(name, idPath(id)); return; }
  SRC.sel = name;
  SRC.line = +id.closest('.ln').dataset.l;
  markLines(); renderCrumbs();
});
codeEl.addEventListener('auxclick', (e) => {
  if (e.button !== 1) return;
  const id = srcIdAt(e.target); if (id && id.dataset.k === 'signal') { e.preventDefault(); addFromSource(id.dataset.n, idPath(id)); }
});
codeEl.addEventListener('dblclick', (e) => {
  const id = srcIdAt(e.target); if (!id) return;
  window.getSelection()?.removeAllRanges();
  const name = id.dataset.n, k = id.dataset.k;
  if (k === 'instance') enterInstance(name);
  else if (k === 'module') {
    const line = +id.closest('.ln').dataset.l;
    const inst = Object.entries(SRC.view.instances).find(([, i]) => i.line === line);
    if (inst) enterInstance(inst[0]);
  } else if (k === 'signal') traceFrom(SRC.scope, name, e.shiftKey);
});
codeEl.addEventListener('contextmenu', (e) => {
  const id = srcIdAt(e.target); if (!id) return;
  e.preventDefault();
  const name = id.dataset.n, k = id.dataset.k;
  const items = [];
  if (k === 'signal') {
    items.push({ label: 'Trace drivers', fn: () => traceFrom(SRC.scope, name, false) });
    items.push({ label: 'Trace loads', fn: () => traceFrom(SRC.scope, name, true) });
    const p = idPath(id);
    if (p) items.push({ label: `Add ${name}.${p} to waveform`, fn: () => addFromSource(name, p) });
    items.push({ label: p ? `Add all of ${name} to waveform` : 'Add to waveform', fn: () => addFromSource(name) });
    items.push(null);
    items.push({ label: 'Ask AI about this signal…', fn: () => openAsk(`What drives ${SRC.scope}.${name} and why does it have this value at the cursor?`) });
  }
  if (k === 'instance') items.push({ label: 'Go into ' + name, fn: () => enterInstance(name) });
  items.push({ label: 'Copy hierarchical name', fn: () => navigator.clipboard?.writeText(SRC.scope + '.' + name) });
  showMenu(e.clientX, e.clientY, items);
});

$('b-src').onclick = () => {
  if (SRC.open) { showSrcPane(false); return; }
  if (SRC.view) { showSrcPane(true); srcAnnot(); return; }
  const sel = sigRows().find((r) => S.selected.has(r.name)) || sigRows()[0];
  if (sel) traceSignal(sel.name, false); else showSrcPane(true);
};
$('src-close').onclick = () => showSrcPane(false);
$('src-ann').onchange = srcAnnot;
$('src-ann-pos').value = annPos();
$('src-ann-pos').onchange = () => {
  try { localStorage.setItem('wv-ann-pos', $('src-ann-pos').value); } catch (e) { /* ignore */ }
  annLayout();
};
function srcHist(d) {
  const n = SRC.hpos + d;
  if (n < 0 || n >= SRC.hist.length) return;
  SRC.hpos = n;
  const h = SRC.hist[n];
  srcOpen(h.scope, h.line, { noHist: true, sel: h.sel, fileOf: h.file });
}
$('src-back').onclick = () => srcHist(-1);
$('src-fwd').onclick = () => srcHist(1);
$('hsplit').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const y0 = e.clientY, h0 = $('srcpane').offsetHeight;
  const mv = (ev) => { document.documentElement.style.setProperty('--src-h', Math.max(80, Math.min(innerHeight - 200, h0 - (ev.clientY - y0))) + 'px'); draw(); };
  const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); requestData(); };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
});

// a double-click on a waveform row traces its drivers (Shift: its loads)
canvas.addEventListener('dblclick', (e) => {
  const rect = canvas.getBoundingClientRect();
  const i = rowAtY(e.clientY - rect.top);
  if (i >= 0 && isDiv(S.rows[i])) renameDivider(i);
  else if (i >= 0) traceSignal(S.rows[i].name, e.shiftKey);
});

// the agent (or another browser) moved the source view
let lastSourceAt = 0;
function followSource(st) {
  const src = st.source;
  if (!src || !src.at || src.at === lastSourceAt) return;
  lastSourceAt = src.at;
  if (st.last && st.last.client === S.client) return;
  srcOpen(src.scope, src.line, { sel: src.signal, quiet: true, fileOf: src.file });
}

// ---------------------------------------------------------------------------

// Open dialog: this PC or a host of ~/.ssh/config, then a folder, then a dump
// ---------------------------------------------------------------------------

// mode: 'dump' lists waveform files; 'rtl' lists what --rtl takes, to fill the RTL field
const OP = { host: '', path: '', file: null, seq: 0, hosts: false, hasDump: false, busy: false, local: 'This PC', mode: 'dump', rtlDir: '' };
const OTHER_HOST = '\u0000other';

function opRemembered(key) { try { return localStorage.getItem('wv-open-' + key) || ''; } catch (e) { return ''; } }
function opRemember(key, v) { try { localStorage.setItem('wv-open-' + key, v); } catch (e) { /* ignore */ } }
function opMsg(text, bad) { $('op-msg').textContent = text; $('op-msg').classList.toggle('bad', !!bad); }
function opSize(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}
function opChosenHost() {
  const v = $('op-host').value;
  return v === OTHER_HOST ? $('op-manual').value.trim() : v;
}
function opPick(entry, row) {
  OP.file = entry;
  $('op-scope').value = opRemembered('scope:' + OP.host + ':' + entry.path);
  for (const el of $('op-list').children) el.classList.toggle('sel', el === row);
  $('op-open').disabled = OP.busy;
}

async function opList(host, path) {
  const seq = ++OP.seq;
  const rtl = OP.mode === 'rtl';
  if (!rtl) OP.file = null;
  $('op-open').disabled = true;
  $('op-list').replaceChildren();
  opMsg(host ? `Connecting to ${host}…` : 'Reading…');
  try {
    const req = { host, path, kind: rtl ? 'rtl' : 'dumps' };
    if (host) req.env = $('op-env').value;
    const d = await api('/api/ls', req);
    if (seq !== OP.seq) return;
    OP.host = host; OP.parent = d.parent;
    if (host) opRemember('env:' + host, $('op-env').value);
    if (rtl) { OP.rtlDir = d.path; opRemember('rtldir:' + host, d.path); } else { OP.path = d.path; opRemember('path:' + host, d.path); }
    $('op-path').value = d.path === '*' ? '' : d.path;
    $('op-up').disabled = d.parent === null || d.parent === undefined;
    opRemember('host', host);
    for (const e of d.entries) {
      const row = document.createElement('div');
      row.className = 'op-item' + (e.dir && !e.db ? ' dir' : '') + (e.db ? ' db' : '');
      const name = document.createElement('span');
      name.textContent = (e.db ? '▣ ' : e.dir ? '▸ ' : '') + e.name;
      const size = document.createElement('span');
      size.className = 'dim';
      size.textContent = e.db ? 'Verdi KDB' : e.dir ? '' : /\.wvrc$/i.test(e.name) ? 'saved view' : opSize(e.size);
      row.append(name, size);
      if (e.db) row.onclick = () => opRtlChoose(e.path);
      else if (e.dir) row.onclick = () => opList(host, e.path);
      else if (rtl) row.onclick = () => opRtlChoose(e.path);
      else {
        row.onclick = () => opPick(e, row);
        row.ondblclick = () => { opPick(e, row); opOpen(); };
        if (OP.file && OP.file.path === e.path) opPick(e, row);  // back from the RTL listing: still chosen
      }
      $('op-list').append(row);
    }
    const files = d.entries.filter((e) => !e.dir).length;
    if (rtl) opMsg(`${host || OP.local}: click a filelist (.f), a design .json / .xml, a Verdi KDB (work.lib++, simv.daidir), or press Use this folder` + (d.more ? ' (list cut short)' : ''));
    else opMsg(`${host || OP.local}: ${files} waveform file${files === 1 ? '' : 's'} here (a .wvrc opens the dump on its 'dump' line, with its view)` + (d.more ? ' (list cut short)' : ''));
  } catch (err) {
    if (seq !== OP.seq) return;
    opMsg(err.message + (host ? '  (ssh must log in without a prompt: a key with ssh-agent, and a known host key)' : ''), true);
  }
}

// -- the RTL field from a listing: a filelist / design file, or the folder shown
function opSetMode(mode) {
  OP.mode = mode;
  const rtl = mode === 'rtl';
  $('op-rtl-browse').hidden = rtl;
  $('op-rtl-here').hidden = !rtl;
  $('op-rtl-back').hidden = !rtl;
  $('opendlg').classList.toggle('rtl-mode', rtl);
}
function opRtlBrowse() {
  const host = opChosenHost();
  if (host !== OP.host) { opMsg('Press Connect first', true); return; }
  opSetMode('rtl');
  const typed = $('op-rtl').value.trim();
  // start where the field points (its folder), else where the RTL was last chosen, else at the dump
  let start = opRemembered('rtldir:' + host) || OP.path;
  if (typed) start = /\.(f|F|vc|flist|json|xml)$/.test(typed) ? typed.replace(/[\\/][^\\/]*$/, '') || typed : typed;
  opList(OP.host, start);
}
function opRtlChoose(path) {
  $('op-rtl').value = path;
  opRtlBack();
}
function opRtlBack() {
  opSetMode('dump');
  opList(OP.host, OP.path);
}

async function opOpen() {
  if (!OP.file || OP.busy) return;
  OP.busy = true;
  OP.seq++;  // a listing still on its way must not replace this message
  $('op-open').disabled = true;
  opMsg(`Opening ${OP.file.name}…`);
  try {
    const req = { host: OP.host, path: OP.file.path, rtl: $('op-rtl').value, scope: $('op-scope').value, async: true };
    if (OP.host) req.env = $('op-env').value;
    const { job } = await api('/api/open', req);
    // the server says what the open is doing (its reader, the listing, the name index...) until it is done
    let st;
    for (;;) {
      await new Promise((r) => setTimeout(r, 700));
      st = await api('/api/open/status?job=' + job);
      if (st.done) break;
      const s = Math.round(st.elapsed);
      opMsg(`${st.phase}${st.detail ? ' — ' + st.detail : ''}  (${s >= 60 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : s + ' s'})`);
    }
    if (st.code !== 200) { const e = new Error((st.result && st.result.error) || ('HTTP ' + st.code)); e.data = st.result || {}; throw e; }
    opRemember('rtl:' + OP.host, $('op-rtl').value);
    opRemember('scope:' + OP.host + ':' + OP.file.path, $('op-scope').value);
    if (OP.host) opRemember('env:' + OP.host, $('op-env').value);
    location.reload();
  } catch (err) {
    OP.busy = false;
    $('op-open').disabled = false;
    const d = err.data || {};
    if (d.too_many) {
      // too many signals to list: the first levels of the hierarchy, largest first, to pick from
      $('op-scopes').replaceChildren(...d.scopes.map(([s, n]) => { const o = document.createElement('option'); o.value = s; o.label = `${n.toLocaleString()} signals`; return o; }));
      const sc = $('op-scope').value.trim();
      opMsg(sc
        ? `${sc} still holds ${d.signals.toLocaleString()} signals: too many to list. Pick a scope below it (the field offers the largest), or clear Scope and open the whole dump through its name index (the first time builds the index: a minute or two).`
        : `${OP.file.name} has ${d.signals.toLocaleString()} signals: too many to list at once. Enter a scope (the field offers the largest first levels) and press Open again.`, true);
      $('op-scope').focus();
      return;
    }
    opMsg(err.message, true);
  }
}

// the server environment is per host (Verdi and the license live elsewhere on each)
function opEnvFor(host) {
  $('op-env-row').hidden = !host;
  if (host) $('op-env').value = opRemembered('env:' + host);
}

function opHostChanged() {
  const other = $('op-host').value === OTHER_HOST;
  $('op-manual').hidden = !other;
  const host = opChosenHost();
  opSetMode('dump');
  $('op-rtl').value = opRemembered('rtl:' + host);
  opEnvFor(host);
  // a folder belongs to one machine: never carry it over to another
  if (other && !host) { $('op-path').value = ''; $('op-list').replaceChildren(); OP.file = null; $('op-open').disabled = true; opMsg('Enter a host, then Connect'); $('op-manual').focus(); return; }
  if (host) { $('op-list').replaceChildren(); $('op-path').value = opRemembered('path:' + host); OP.file = null; $('op-open').disabled = true; opMsg('Press Connect'); return; }
  opList('', opRemembered('path:'));
}

async function showOpen() {
  $('op-cancel').hidden = !OP.hasDump;
  $('opendlg').showModal();
  if (OP.hosts) return;
  OP.hosts = true;
  let hosts = [];
  try {
    const r = await api('/api/hosts');
    hosts = r.hosts;
    if (r.local) OP.local = r.local;
  } catch (e) { /* no ssh config */ }
  const sel = $('op-host');
  sel.replaceChildren(new Option(OP.local, ''), ...hosts.map((h) => new Option(h, h)), new Option('Other host…', OTHER_HOST));
  const last = opRemembered('host');
  if (hosts.includes(last)) sel.value = last;
  opHostChanged();
}

$('b-open').onclick = showOpen;
$('op-host').onchange = opHostChanged;
$('op-connect').onclick = () => { const h = opChosenHost(); if (h || $('op-host').value === '') opList(h, h ? $('op-path').value.trim() : OP.path); };
$('op-go').onclick = () => opList(opChosenHost(), $('op-path').value.trim());
$('op-up').onclick = () => { if (OP.parent !== null && OP.parent !== undefined) opList(OP.host, OP.parent); };
$('op-open').onclick = opOpen;
$('op-rtl-browse').onclick = opRtlBrowse;
$('op-rtl-here').onclick = () => opRtlChoose(OP.rtlDir);
$('op-rtl-back').onclick = opRtlBack;
$('op-cancel').onclick = () => { opSetMode('dump'); $('opendlg').close(); };
$('op-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('op-go').click(); });
$('op-manual').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('op-connect').click(); });
$('op-manual').addEventListener('input', () => { OP.seq++; $('op-path').value = opRemembered('path:' + opChosenHost()); opEnvFor(opChosenHost()); $('op-list').replaceChildren(); OP.file = null; $('op-open').disabled = true; opMsg('Press Connect'); });
// with nothing loaded there is nothing behind the dialog to go back to
$('opendlg').addEventListener('cancel', (e) => { if (!OP.hasDump) e.preventDefault(); });

// ---------------------------------------------------------------------------

(async function init() {
  try { const t = localStorage.getItem('wv-theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) { /* ignore */ }
  readColors();
  const session = await api('/api/session');
  OP.hasDump = !!session.dump;
  if (!session.dump) { setPill('st-conn', 'no waveform open', ''); showOpen(); return; }
  await loadSignals();
  connect();
  watchIndex();
  // a deep link: #diagram / #treemap, with =scope, opens it at once
  const m = /^#(diagram|treemap)(?:=(.*))?$/.exec(location.hash);
  if (m) showDiagram(m[2] ? decodeURIComponent(m[2]) : (S.scope || ''), m[1]);
})();
