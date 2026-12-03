'use strict';
/* Alpha Competition Tracker — GitHub Pages frontend.
 *
 * Data comes from two places, labelled clearly on the page:
 *  1. competitions.json (same repo) — the watcher's snapshot, refreshed by
 *     GitHub Actions (target: every 5 min). Competition metadata, pools,
 *     the estimated cutoff and the last-10 history all live here.
 *  2. Binance's own public Alpha API, called straight from the browser
 *     (no key, no login; CORS is open: access-control-allow-origin: *):
 *       ticker: .../alpha-trade/ticker?symbol={alphaId}USDT (USDC fallback)
 *         -> lastPrice, priceChangePercent, quoteVolume (Alpha 24h volume),
 *            count (24h trades)
 *       klines: .../alpha-trade/klines?symbol={alphaId}USDT&interval=1m|5m|15m|1h
 *         -> OHLC + volume + trade counts. Full candles feed BOTH the live
 *            trading chart and the live-cutoff math, so they never disagree.
 *     Klines' taker-buy fields equal total volume, so NO buy/sell split is
 *     claimed from them — the 0.5 buy share stays an assumption, and every
 *     cutoff on this page is labelled estimate / upper bound.
 * There is NO public endpoint for the competition leaderboard/cutoff:
 * the real cutoff exists only inside the signed-in Binance app.
 *
 * LIVE CUTOFF (the most important block): Binance's leaderboard updates
 * only once an hour, so between updates Rahim is blind. This page shows
 * the cutoff live minute-by-minute:
 *   cutoff_now = cutoff_snapshot + (Alpha volume added since snapshot
 *                 x buy share 0.5) / topN
 * Anchor, in priority order: (1) the real cutoff Rahim types in from his
 * Binance app + its time (saved in localStorage, per competition); (2) if
 * he doesn't enter it, the anchor is estimated from 1h klines summed from
 * the period start to the last completed hour. Growth comes from 1m klines
 * since the anchor. Verified 2026-12-03 ~14:00 Dhaka (CT, top 2000):
 *   last 5 min $112,242.67 -> +$28.06 | last 15 min $355,607.11 -> +$88.90
 *   last 30 min $708,106.24 -> +$177.03 | last 60 min $1,270,137.20 -> +$317.53
 * Caveats shown in the UI: buy share 0.5 is an assumption; day
 * multipliers (e.g. CT Day 7 = 1.0x) apply to effective volume — if a
 * competition's multiplier is known it is applied, else the estimate is
 * labelled before-multiplier; the real final cutoff is only in the app.
 *
 * LIVE CHART: candlesticks + volume bars drawn with TradingView
 * Lightweight Charts (MIT) from the same Binance Alpha klines. Binance
 * offers no official embeddable Alpha chart, so drawing Binance's own
 * kline data ourselves is the correct approach. Token switcher covers any
 * Alpha token (list from the public token-list endpoint); intervals
 * 1m / 5m / 15m / 1h; auto-refresh every 60s.
 */

var DATA_URL = 'competitions.json';
var REFRESH_MS = 60 * 1000;
var ALPHA_TICKER = 'https://www.binance.com/bapi/defi/v1/public/alpha-trade/ticker?symbol=';
var ALPHA_KLINES = 'https://www.binance.com/bapi/defi/v1/public/alpha-trade/klines?symbol=';
var ALPHA_TOKEN_LIST = 'https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list';
/* Known alphaIds, verified 2026-12-03 from Binance's token list. The watcher
   also writes alpha_id into competitions.json; that wins when present. */
var ALPHA_IDS = { CT: 'ALPHA_1228', RIVER: 'ALPHA_381', PIEVERSE: 'ALPHA_469', XDP: 'ALPHA_1214' };
var EST_LABEL = 'আনুমানিক / ঊর্ধ্বসীমা — আসল কাটঅফ শুধু Binance অ্যাপেই দেখা যায়';
var BUY_SHARE = 0.5; /* assumption — klines give no real buy/sell split */
var KLINE_TTL_MS = 45 * 1000;

var DATA = null;
var live = {};    // symbol -> {price, chgPct, vol24h, trades, at} or {err:true, at}
var lastHourVol = {}; // symbol -> Alpha volume since the current clock hour started (USD)
var lastHourMeta = {}; // symbol -> {mins, hourLabel} for the current-hour volume
var activePeriods = []; // {comp, period, state}
var lastUpdatedAt = null;
var savedSelect = '';
var savedVol = '';
var liveCut = {};   // symbol -> live-cutoff state (see computeLiveCutoff)
var intraHour = {}; // symbol -> intra-hour live volume state (see computeIntraHour)
var candleCache = {};  // sym|interval -> {rows, limit, at}
var candlePending = {}; // sym|interval -> Promise (dedupe in-flight fetches)
var tokenMap = null; // symbol -> {alphaId, quote}
var chartState = { sym: null, interval: '5m', chart: null, candleSeries: null, volSeries: null, ready: false };

/* ---------- formatting ---------- */
function fmtUSD(n, dec) {
  if (n === null || n === undefined || isNaN(n)) return 'পাওয়া যায়নি';
  var d = (dec !== undefined) ? dec : (Math.abs(n) >= 1000 ? 0 : 2);
  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtNum(n) {
  if (n === null || n === undefined || isNaN(n)) return 'পাওয়া যায়নি';
  return Number(n).toLocaleString('en-US');
}
function fmtDhaka(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d)) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(d) + ' (ঢাকা)';
}
function dhakaHHMM(ms) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(ms));
}
function ageText(iso) {
  if (!iso) return '';
  var mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'এইমাত্র';
  if (mins < 60) return mins + ' মিনিট আগে';
  var h = Math.floor(mins / 60);
  return h + ' ঘণ্টা ' + (mins % 60) + ' মিনিট আগে';
}
function countdownText(endISO) {
  var ms = new Date(endISO).getTime() - Date.now();
  if (ms <= 0) return 'শেষ';
  var s = Math.floor(ms / 1000);
  var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600);
  var m = Math.floor(s % 3600 / 60), sec = s % 60;
  var out = (d ? d + 'দিন ' : '') + ('0' + h).slice(-2) + 'ঘ ' + ('0' + m).slice(-2) + 'মি ' + ('0' + sec).slice(-2) + 'সে';
  return out;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ---------- data ---------- */
function currentPeriod(comp, now) {
  var periods = comp.periods || [];
  var upcoming = null;
  for (var i = 0; i < periods.length; i++) {
    var p = periods[i];
    var s = new Date(p.start).getTime(), e = new Date(p.end).getTime();
    if (s <= now && now <= e) return { period: p, state: 'চলছে' };
    if (s > now && (!upcoming || s < new Date(upcoming.start).getTime())) upcoming = p;
  }
  if (upcoming) return { period: upcoming, state: 'আসছে' };
  return null;
}
function alphaIdOf(comp) {
  return comp.alpha_id || ALPHA_IDS[comp.symbol] || null;
}

function buildActive() {
  var now = Date.now();
  activePeriods = [];
  (DATA.competitions || []).forEach(function (comp) {
    if (comp.status === 'ended') return;
    var cur = currentPeriod(comp, now);
    if (cur) activePeriods.push({ comp: comp, period: cur.period, state: cur.state });
  });
}

/* ---------- render: snapshot ---------- */
function renderStatus() {
  var snap = document.getElementById('snapBadge');
  var fresh = document.getElementById('freshLine');
  if (!DATA || !DATA.updated_at) {
    snap.textContent = 'স্ন্যাপশট: পাওয়া যায়নি';
    fresh.textContent = '';
    return;
  }
  var ageMin = (Date.now() - new Date(DATA.updated_at).getTime()) / 60000;
  snap.textContent = 'স্ন্যাপশট: ' + fmtDhaka(DATA.updated_at) + ' (' + ageText(DATA.updated_at) + ')';
  snap.classList.toggle('stale', ageMin > 30);
  fresh.textContent = ageMin > 30
    ? 'স্ন্যাপশট ৩০ মিনিটের বেশি পুরনো — GitHub Actions-এর ওয়াচার আপডেট দেরি করছে। লাইভ দাম/ভলিউম নিচে দেখুন।'
    : 'GitHub ওয়াচার প্রতি ৫ মিনিটে স্ন্যাপশট আপডেট করে (শিডিউলারের দেরি হতে পারে)। লাইভ দাম/ভলিউম ব্রাউজার থেকে প্রতি ৬০ সেকেন্ডে আসে।';
}

function cardHtml(item) {
  var comp = item.comp, p = item.period;
  var cutoff = (p.last_estimated_cutoff !== null && p.last_estimated_cutoff !== undefined)
    ? p.last_estimated_cutoff : null;
  var perPersonUsd = null;
  var snapPrice = p.alpha_price_usd || null;
  if (comp.per_person && snapPrice) perPersonUsd = comp.per_person * snapPrice;
  var liveP = live[comp.symbol];
  if (comp.per_person && liveP && liveP.price) perPersonUsd = comp.per_person * liveP.price;
  var ann = comp.announcement_url
    ? '<p class="small"><a href="' + esc(comp.announcement_url) + '" target="_blank" rel="noopener">Binance-এর অফিসিয়াল ঘোষণা ↗</a></p>' : '';
  var liveCutBlock = '';
  if (item.state === 'চলছে') {
    /* The anchor form is rendered once here; renderLiveCutoff() only
       rewrites the numbers div (#livecut-body-*) so typing is never wiped. */
    var lastHourMs = Date.now() - (Date.now() % 3600000);
    liveCutBlock = '<div class="livecut" id="livecut-' + esc(comp.symbol) + '">' +
      '<h4>লাইভ কাটঅফ — Binance-এর ঘণ্টার আপডেটের মাঝখানের সময়টুকু</h4>' +
      '<div id="livecut-body-' + esc(comp.symbol) + '"><p class="muted">লাইভ কাটঅফ হিসাব হচ্ছে…</p></div>' +
      '<div class="anchor-form">' +
        '<input type="number" min="0" step="any" inputmode="decimal" id="anchorVal-' + esc(comp.symbol) + '" placeholder="Binance-এর শেষ আপডেটের কাটঅফ ($)">' +
        '<input type="time" id="anchorTime-' + esc(comp.symbol) + '" value="' + dhakaHHMM(lastHourMs) + '">' +
        '<button type="button" class="primary" onclick="saveAnchor(\'' + esc(comp.symbol) + '\',\'' + esc(p.label) + '\')">সেভ করুন</button>' +
        '<button type="button" onclick="clearAnchor(\'' + esc(comp.symbol) + '\',\'' + esc(p.label) + '\')">মুছুন</button>' +
      '</div>' +
      '<p class="small" id="anchor-saved-' + esc(comp.symbol) + '"></p>' +
      '<p class="small">Binance অ্যাপের লিডারবোর্ডে শেষ আপডেটের কাটঅফ (যেমন ১৫:০০) আর তার সময় লিখে সেভ করুন — সেটাই সবচেয়ে নির্ভুল অ্যাঙ্কর। না লিখলে ১ ঘণ্টার klines থেকে আনুমানিক অ্যাঙ্কর ধরা হয়। কেনার ভাগ ০.৫ ধরা (আসল ভাগ জানা যায় না); দিনের মাল্টিপ্লায়ার (যেমন CT Day 7 = 1.0x) জানা থাকলে হিসেবে ধরা হয়, না থাকলে মাল্টিপ্লায়ার-ছাড়া হিসাব।</p>' +
    '</div>';
  }
  /* Intra-hour panel: rendered once here; renderIntraHour() only rewrites
     the numbers div (#intrahour-body-*). */
  var intraHourBlock = '';
  if (item.state === 'চলছে') {
    intraHourBlock = '<div class="intrahour" id="intrahour-' + esc(comp.symbol) + '">' +
      '<h4>ঘণ্টার ভেতরের লাইভ ভলিউম — পরের আপডেটের আগের ছবি (আনুমানিক)</h4>' +
      '<div id="intrahour-body-' + esc(comp.symbol) + '"><p class="muted">ঘণ্টার ভেতরের ভলিউম হিসাব হচ্ছে…</p></div>' +
      '<p class="small">Binance-এর লিডারবোর্ড ঘণ্টায় একবার আপডেট হয়। এই প্যানেল সবচেয়ে সাম্প্রতিক পূর্ণ ঘণ্টা (যে ঘণ্টাই হোক) থেকে এখন পর্যন্ত ১ মিনিটের klines যোগ করে দেখায় — এই ঘণ্টায় কত ভলিউম হয়েছে, আর এখনকার গতিতে পরের পূর্ণ ঘণ্টার আপডেটে কাটঅফ কত হতে পারে।</p>' +
    '</div>';
  }
  return '' +
  '<article class="card" data-sym="' + esc(comp.symbol) + '">' +
    '<div class="comp-head"><h3>' + esc(comp.name) + ' (' + esc(comp.symbol) + ')</h3>' +
    '<span class="tag' + (item.state === 'আসছে' ? ' soon' : '') + '">' + item.state + ' · ' + esc(p.label) + '</span></div>' +
    '<div class="kv">' +
      '<div><span>পুরস্কারের পুল</span><b>' + fmtNum(comp.pool) + ' ' + esc(comp.symbol) + '</b></div>' +
      '<div><span>জনপ্রতি পুরস্কার</span><b>' + fmtNum(comp.per_person) + ' ' + esc(comp.symbol) +
        (perPersonUsd ? ' (≈ ' + fmtUSD(perPersonUsd) + ')' : '') + '</b></div>' +
      '<div><span>বিজয়ী (Top N)</span><b>Top ' + fmtNum(comp.top_n || 2000) + '</b></div>' +
      '<div><span>' + (item.state === 'চলছে' ? 'শেষ হতে বাকি' : 'শুরু হতে বাকি') + '</span><b data-cd="' + esc(item.state === 'চলছে' ? p.end : p.start) + '">' +
        countdownText(item.state === 'চলছে' ? p.end : p.start) + '</b></div>' +
      '<div><span>শুরু (ঢাকা)</span>' + fmtDhaka(p.start) + '</div>' +
      '<div><span>শেষ (ঢাকা)</span>' + fmtDhaka(p.end) + '</div>' +
    '</div>' +
    (item.state === 'চলছে'
      ? '<div class="cutoff"><div class="lbl">Rank #' + fmtNum(comp.top_n || 2000) + ' — এই ভলিউম থাকলেই যোগ্য (আনুমানিক, স্ন্যাপশট)</div>' +
        '<div class="big">' + (cutoff !== null ? fmtUSD(cutoff) : 'পাওয়া যায়নি') + '</div>' +
        '<div class="lbl">' + EST_LABEL + '</div>' +
        '<div class="asof">হিসাবের সময়: ' + (p.cutoff_as_of ? fmtDhaka(p.cutoff_as_of) : '—') +
        (p.cutoff_source ? ' · উৎস: ' + esc(p.cutoff_source) : '') + '</div>' +
        '<div class="asof">রাউন্ডের আনুমানিক মোট কেনা: ' + fmtUSD(p.est_buy_volume_usd) +
        ' · Alpha ২৪ঘ ভলিউম (স্ন্যাপশট): ' + fmtUSD(p.alpha_vol24h_usd) + '</div></div>'
      : '<p class="muted">এই পিরিয়ড এখনো শুরু হয়নি — শুরু হলে এখানে আনুমানিক কাটঅফ দেখাবে।</p>') +
    liveCutBlock +
    intraHourBlock +
    '<div class="livebox" id="live-' + esc(comp.symbol) + '">' +
      '<h4><span class="dot off"></span>লাইভ — Binance Alpha API (ব্রাউজার থেকে, প্রতি ৬০ সেকেন্ডে)</h4>' +
      '<p class="muted">লাইভ ডেটা লোড হচ্ছে…</p>' +
    '</div>' +
    ann +
  '</article>';
}

function renderActive() {
  var box = document.getElementById('activeList');
  if (!activePeriods.length) {
    box.innerHTML = '<p class="muted">এই মুহূর্তে কোনো চলমান কম্পিটিশন নেই। নতুন ঘোষণা এলে GitHub ওয়াচার নিজে যোগ করবে।</p>';
    return;
  }
  box.innerHTML = activePeriods.map(cardHtml).join('');
  activePeriods.forEach(function (item) {
    renderLive(item.comp.symbol);
    if (item.state === 'চলছে') renderLiveCutoff(item);
  });
}

function renderHistory() {
  var box = document.getElementById('historyList');
  var hist = (DATA && DATA.history) || [];
  if (!hist.length) {
    box.innerHTML = '<p class="muted">এখনো কোনো শেষ হওয়া কম্পিটিশনের রেকর্ড নেই।</p>';
    return;
  }
  var rows = hist.map(function (h, i) {
    var cut = (h.estimated_cutoff !== null && h.estimated_cutoff !== undefined)
      ? fmtUSD(h.estimated_cutoff) : 'পাওয়া যায়নি';
    return '<tr><td>#' + (i + 1) + '</td><td><b>' + esc(h.symbol) + '</b> · ' + esc(h.period || '') +
      '</td><td>' + fmtDhaka(h.end) + '</td><td>' + fmtNum(h.pool) + ' ' + esc(h.symbol) +
      '</td><td>' + fmtNum(h.per_person) + '</td><td>' + cut + '</td></tr>';
  }).join('');
  var cards = hist.map(function (h, i) {
    var cut = (h.estimated_cutoff !== null && h.estimated_cutoff !== undefined)
      ? fmtUSD(h.estimated_cutoff) : 'পাওয়া যায়নি';
    return '<div class="card"><b>#' + (i + 1) + ' ' + esc(h.symbol) + ' · ' + esc(h.period || '') + '</b>' +
      '<br>শেষ: ' + fmtDhaka(h.end) + '<br>পুল: ' + fmtNum(h.pool) + ' ' + esc(h.symbol) +
      ' · জনপ্রতি: ' + fmtNum(h.per_person) + '<br>আনুমানিক কাটঅফ: <b>' + cut + '</b></div>';
  }).join('');
  box.innerHTML = '<table class="hist"><thead><tr><th>#</th><th>টোকেন</th><th>শেষ (ঢাকা)</th><th>পুল</th><th>জনপ্রতি</th><th>আনুমানিক কাটঅফ</th></tr></thead><tbody>' +
    rows + '</tbody></table><div class="hist-cards">' + cards + '</div>' +
    '<p class="small">History-র কাটঅফগুলো শেষ প্রকাশিত/আনুমানিক হিসাব — আসল ফাইনাল কাটঅফ Binance প্রকাশ করে না।</p>';
}

/* ---------- eligibility checker (uses the LIVE cutoff when available) ---------- */
function effectiveCutoff(item) {
  var L = liveCut[item.comp.symbol];
  if (L && L.cutoffNow !== undefined && !L.err) return { value: L.cutoffNow, live: true };
  var c = item.period.last_estimated_cutoff;
  return { value: (c !== null && c !== undefined) ? c : null, live: false };
}
function renderSelect() {
  var sel = document.getElementById('compSelect');
  var opts = activePeriods.filter(function (it) { return it.state === 'চলছে'; }).map(function (it) {
    var p = it.period;
    var eff = effectiveCutoff(it);
    var has = eff.value !== null;
    return '<option value="' + esc(it.comp.symbol + '|' + p.label) + '"' + (has ? '' : ' disabled') + '>' +
      esc(it.comp.symbol + ' — ' + p.label) + (has ? ' (কাটঅফ ' + fmtUSD(eff.value) + (eff.live ? ', লাইভ' : '') + ')' : ' (কাটঅফ পাওয়া যায়নি)') + '</option>';
  }).join('');
  var html = opts || '<option value="">কোনো চলমান পিরিয়ড নেই</option>';
  if (sel.innerHTML !== html) sel.innerHTML = html;
  if (savedSelect) sel.value = savedSelect;
  var inp = document.getElementById('myVol');
  if (savedVol !== '') inp.value = savedVol;
}
function checkEligibility() {
  var sel = document.getElementById('compSelect');
  var box = document.getElementById('eligResult');
  savedSelect = sel.value;
  savedVol = document.getElementById('myVol').value;
  var val = parseFloat(savedVol);
  if (!sel.value) { box.className = 'elig idle'; box.textContent = 'কোনো চলমান পিরিয়ড নেই।'; return; }
  if (isNaN(val) || val < 0) {
    box.className = 'elig idle';
    box.textContent = 'আপনার মোট কেনার ভলিউম (USD) লিখুন — ফলাফল এখানে দেখাবে।';
    return;
  }
  var parts = sel.value.split('|');
  var item = null;
  activePeriods.forEach(function (it) {
    if (it.comp.symbol === parts[0] && it.period.label === parts[1]) item = it;
  });
  if (!item) { box.className = 'elig idle'; box.textContent = 'কম্পিটিশন পাওয়া যায়নি।'; return; }
  var eff = effectiveCutoff(item);
  var cutoff = eff.value;
  if (cutoff === null) {
    box.className = 'elig idle';
    box.textContent = 'এই পিরিয়ডের আনুমানিক কাটঅফ এখনো পাওয়া যায়নি — একটু পরে আবার দেখুন।';
    return;
  }
  var topN = item.comp.top_n || 2000;
  var which = eff.live ? 'লাইভ কাটঅফ' : 'স্ন্যাপশট কাটঅফ';
  if (val >= cutoff) {
    box.className = 'elig ok';
    box.innerHTML = '<b>✓ Eligible — যোগ্য</b><br>আপনার ভলিউম ' + fmtUSD(val) + ' · আনুমানিক কাটঅফ ' + fmtUSD(cutoff) +
      ' (Rank #' + fmtNum(topN) + ', ' + which + ' দিয়ে হিসাব)। আপনি কাটঅফের চেয়ে ' + fmtUSD(val - cutoff) + ' বেশি আছেন।<br>' +
      '<span class="small">মনে রাখবেন: এটা আনুমানিক ঊর্ধ্বসীমা — আসল কাটঅফ শুধু Binance অ্যাপে দেখা যায়।</span>';
  } else {
    box.className = 'elig no';
    box.innerHTML = '<b>✗ Not Eligible — এখনো যোগ্য নয়</b><br>আপনার ভলিউম ' + fmtUSD(val) + ' · আনুমানিক কাটঅফ ' + fmtUSD(cutoff) +
      ' (Rank #' + fmtNum(topN) + ', ' + which + ' দিয়ে হিসাব)। যোগ্য হতে আরো <b>' + fmtUSD(cutoff - val) + '</b> ভলিউম দরকার।<br>' +
      '<span class="small">মনে রাখবেন: এটা আনুমানিক ঊর্ধ্বসীমা — আসল কাটঅফ শুধু Binance অ্যাপে দেখা যায়।</span>';
  }
}

/* ---------- Binance Alpha API: shared klines (chart + live cutoff) ---------- */
function klineCandles(j) {
  /* Full candles: [openTime, open, high, low, close, baseVol, closeTime,
     quoteVol, trades, takerBuyBase, takerBuyQuote, ...] */
  var rows = (j && j.data) || [];
  var out = [];
  rows.forEach(function (r) {
    if (!r || r.length < 9) return;
    var o = parseFloat(r[1]), h = parseFloat(r[2]), l = parseFloat(r[3]), c = parseFloat(r[4]);
    var qv = parseFloat(r[7]);
    if ([o, h, l, c, qv].some(isNaN)) return;
    out.push({ t: parseInt(r[0], 10), o: o, h: h, l: l, c: c, qv: qv,
               trades: parseInt(r[8], 10) || 0, closeMs: parseInt(r[6], 10) });
  });
  return out;
}
function mergeCandleRows(listOfRows) {
  /* Sum quote volume across pairs (e.g. RIVER USDT + USDC): the old code
     returned only the first pair that worked, so USDC volume was silently
     dropped (RIVER ~$65K/hour). OHLC comes from the first pair seen. */
  var byT = {}, out = [];
  (listOfRows || []).forEach(function (rows) {
    (rows || []).forEach(function (r) {
      var e = byT[r.t];
      if (!e) {
        e = { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, qv: 0, trades: 0, closeMs: r.closeMs };
        byT[r.t] = e; out.push(e);
      }
      e.qv += r.qv; e.trades += r.trades;
    });
  });
  out.sort(function (a, b) { return a.t - b.t; });
  return out;
}
function resolvePair(sym) {
  /* {alphaId, quote} for a token symbol. Quote comes from the watcher's
     snapshot when known (XDP trades only against USDC); otherwise USDT is
     tried first and USDC on "Invalid symbol". */
  var comp = null, period = null;
  activePeriods.forEach(function (it) {
    if (it.comp.symbol === sym) { comp = it.comp; period = it.period; }
  });
  if (comp) return { alphaId: alphaIdOf(comp), quote: (period && period.alpha_quote) || null };
  if (tokenMap && tokenMap[sym]) return tokenMap[sym];
  if (ALPHA_IDS[sym]) return { alphaId: ALPHA_IDS[sym], quote: null };
  return null;
}
function fetchCandles(sym, interval, limit) {
  var key = sym + '|' + interval;
  var cached = candleCache[key];
  if (cached && cached.limit >= limit && (Date.now() - cached.at) < KLINE_TTL_MS) {
    return Promise.resolve(cached.rows);
  }
  if (candlePending[key]) return candlePending[key];
  var pair = resolvePair(sym);
  if (!pair || !pair.alphaId) return Promise.resolve(null);
  var quotes = pair.quote ? [pair.quote] : ['USDT', 'USDC'];
  var p = Promise.all(quotes.map(function (q) {
    return fetch(ALPHA_KLINES + pair.alphaId + q + '&interval=' + interval + '&limit=' + limit)
      .then(function (r) { return r.json(); })
      .then(klineCandles)
      .catch(function () { return null; });
  })).then(function (all) {
    delete candlePending[key];
    var rows = mergeCandleRows(all);
    if (rows && rows.length) candleCache[key] = { rows: rows, limit: limit, at: Date.now() };
    return rows;
  });
  candlePending[key] = p;
  return p;
}

/* ---------- LIVE CUTOFF ---------- */
function manualAnchor(sym, label) {
  try {
    var raw = localStorage.getItem('alpha-anchor-' + sym + '-' + label);
    if (!raw) return null;
    var a = JSON.parse(raw);
    if (!a || typeof a.v !== 'number' || !a.t) return null;
    return a;
  } catch (e) { return null; }
}
function dhakaTimeToMs(hhmm) {
  /* "HH:MM" today, Dhaka time (UTC+6, no DST) -> epoch ms. */
  var parts = String(hhmm || '').split(':');
  var hh = parseInt(parts[0], 10), mm = parseInt(parts[1], 10);
  if (isNaN(hh) || isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  var ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  var utcMs = Date.parse(ymd + 'T' + ('0' + hh).slice(-2) + ':' + ('0' + mm).slice(-2) + ':00Z');
  if (isNaN(utcMs)) return null;
  return utcMs - 6 * 3600000;
}
function saveAnchor(sym, label) {
  var vEl = document.getElementById('anchorVal-' + sym);
  var tEl = document.getElementById('anchorTime-' + sym);
  var span = document.getElementById('anchor-saved-' + sym);
  var v = vEl ? parseFloat(vEl.value) : NaN;
  var tMs = tEl ? dhakaTimeToMs(tEl.value) : null;
  if (isNaN(v) || v <= 0) {
    if (span) { span.style.color = '#9b1c1c'; span.textContent = 'কাটঅফের সংখ্যাটা লিখুন (0-এর বেশি হতে হবে)।'; }
    return;
  }
  if (tMs === null) {
    if (span) { span.style.color = '#9b1c1c'; span.textContent = 'সময়টা ঠিক করে লিখুন (ঘণ্টা:মিনিট)।'; }
    return;
  }
  if (tMs > Date.now()) {
    if (span) { span.style.color = '#9b1c1c'; span.textContent = 'সময়টা ভবিষ্যতের — এখনকার বা আগের সময় লিখুন।'; }
    return;
  }
  try { localStorage.setItem('alpha-anchor-' + sym + '-' + label, JSON.stringify({ v: v, t: new Date(tMs).toISOString() })); } catch (e) {}
  var item = null;
  activePeriods.forEach(function (it) { if (it.comp.symbol === sym) item = it; });
  if (item) computeLiveCutoff(item);
}
function clearAnchor(sym, label) {
  try { localStorage.removeItem('alpha-anchor-' + sym + '-' + label); } catch (e) {}
  var span = document.getElementById('anchor-saved-' + sym);
  if (span) { span.style.color = ''; span.textContent = 'অ্যাঙ্কর মোছা হয়েছে — এখন থেকে ১ ঘণ্টার klines থেকে আনুমানিক অ্যাঙ্কর ধরা হবে।'; }
  var item = null;
  activePeriods.forEach(function (it) { if (it.comp.symbol === sym) item = it; });
  if (item) computeLiveCutoff(item);
}
function computeLiveCutoff(item) {
  var sym = item.comp.symbol, p = item.period;
  var topN = item.comp.top_n || 2000;
  var nowMs = Date.now();
  var startMs = new Date(p.start).getTime();
  var endMs = new Date(p.end).getTime();
  var manual = manualAnchor(sym, p.label);
  var hours = Math.min(1000, Math.max(1, Math.ceil((nowMs - startMs) / 3600000) + 2));
  var m1limit = 60;
  if (manual) {
    var anchorMs0 = new Date(manual.t).getTime();
    m1limit = Math.min(1000, Math.max(60, Math.ceil((nowMs - anchorMs0) / 60000) + 2));
  }
  return Promise.all([
    fetchCandles(sym, '1h', hours),
    fetchCandles(sym, '1m', m1limit)
  ]).then(function (res) {
    var h1 = res[0] || [], m1 = res[1] || [];
    var out = { updatedAt: Date.now(), topN: topN, minsCovered: 0, note: '' };
    var mult = (p.multiplier !== undefined && p.multiplier !== null) ? p.multiplier : 1;
    out.multiplier = mult;
    var anchorMs, anchorVal, anchorSrc;
    if (manual) {
      anchorMs = new Date(manual.t).getTime();
      anchorVal = manual.v;
      anchorSrc = 'manual';
      if (anchorMs < startMs) {
        anchorMs = startMs;
        out.note = 'অ্যাঙ্করের সময় পিরিয়ড শুরুর আগের ছিল, তাই পিরিয়ড শুরু থেকে হিসাব করা হয়েছে।';
      }
      if (anchorMs > nowMs) {
        out.err = 'অ্যাঙ্করের সময় ভবিষ্যতের — আজকের সঠিক সময় লিখুন।';
        liveCut[sym] = out; renderLiveCutoff(item);
        computeIntraHour(item, h1, m1, null);
        return;
      }
    } else {
      var anchorVol = 0, lastClose = null;
      h1.forEach(function (row) {
        if (row.closeMs >= startMs && row.closeMs <= nowMs) { anchorVol += row.qv; lastClose = row.closeMs; }
      });
      if (lastClose === null) {
        out.err = 'অ্যাঙ্করের জন্য ১ ঘণ্টার ডেটা পাওয়া যায়নি।';
        liveCut[sym] = out; renderLiveCutoff(item);
        computeIntraHour(item, h1, m1, null);
        return;
      }
      anchorMs = lastClose + 1; /* next hour starts: e.g. 15:00 */
      anchorVal = anchorVol * BUY_SHARE * mult / topN;
      anchorSrc = 'estimate';
    }
    var addedVol = 0, firstM1 = null, lastM1 = null;
    m1.forEach(function (row) {
      if (row.closeMs > anchorMs && row.closeMs <= nowMs) {
        addedVol += row.qv;
        if (firstM1 === null) firstM1 = row.closeMs;
        lastM1 = row.closeMs;
      }
    });
    if (m1.length && firstM1 !== null && anchorMs < m1[0].closeMs) {
      out.note = 'অ্যাঙ্কর ' + dhakaHHMM(anchorMs) + ' থেকে ১ মিনিটের ডেটা শুধু ' + dhakaHHMM(m1[0].closeMs) +
        ' পর্যন্ত পাওয়া গেছে — এর আগের বৃদ্ধি হিসাবে আসেনি।';
    }
    var minsCovered = firstM1 !== null ? Math.max(1, Math.round((lastM1 - firstM1) / 60000) + 1) : 0;
    var addedBuys = addedVol * BUY_SHARE * mult;
    var cutoffNow = anchorVal + addedBuys / topN;
    var ratePerMin = minsCovered > 0 ? (addedBuys / topN) / minsCovered : 0;
    var minsToDeadline = Math.max(0, (endMs - nowMs) / 60000);
    out.anchor = anchorVal; out.anchorMs = anchorMs; out.anchorSrc = anchorSrc;
    out.addedVol = addedVol; out.addedBuys = addedBuys; out.cutoffNow = cutoffNow;
    out.ratePerMin = ratePerMin; out.projected = cutoffNow + ratePerMin * minsToDeadline;
    out.minsCovered = minsCovered; out.minsToDeadline = Math.round(minsToDeadline);
    liveCut[sym] = out;
    renderLiveCutoff(item);
    computeIntraHour(item, h1, m1, out);
    checkEligibility();
    renderSelect();
  }).catch(function () {
    liveCut[sym] = { err: 'লাইভ কাটঅফের ডেটা পাওয়া যায়নি — একটু পরে আবার চেষ্টা হবে।', updatedAt: Date.now() };
    renderLiveCutoff(item);
    intraHour[sym] = { err: 'ঘণ্টার ভেতরের ভলিউমের ডেটা পাওয়া যায়নি — একটু পরে আবার চেষ্টা হবে।', updatedAt: Date.now() };
    renderIntraHour(item);
  });
}
function renderLiveCutoff(item) {
  var body = document.getElementById('livecut-body-' + item.comp.symbol);
  if (!body) return;
  var sym = item.comp.symbol, p = item.period;
  var L = liveCut[sym];
  var span = document.getElementById('anchor-saved-' + sym);
  var manual = manualAnchor(sym, p.label);
  if (span) {
    span.style.color = '';
    span.textContent = manual
      ? 'সেভ করা অ্যাঙ্কর: ' + fmtUSD(manual.v) + ' · ' + dhakaHHMM(new Date(manual.t).getTime()) + ' ঢাকা (Binance অ্যাপের সংখ্যা)'
      : 'কোনো অ্যাঙ্কর সেভ করা নেই — ১ ঘণ্টার klines থেকে আনুমানিক অ্যাঙ্কর ধরা হচ্ছে।';
  }
  if (!L) { body.innerHTML = '<p class="muted">লাইভ কাটঅফ হিসাব হচ্ছে…</p>'; return; }
  if (L.err) { body.innerHTML = '<p class="muted">' + esc(L.err) + '</p>'; return; }
  var diff = L.cutoffNow - L.anchor;
  var anchorSrcLine = L.anchorSrc === 'manual'
    ? 'Binance অ্যাপে দেখা সংখ্যা (আপনার লেখা)'
    : '১ ঘণ্টার klines থেকে আনুমানিক অ্যাঙ্কর';
  body.innerHTML =
    '<div class="cutcompare">' +
      '<div class="cutbox binance"><div class="cutbox-lbl">Binance-এর কাটঅফ (মিনিমাম)</div>' +
        '<div class="big">' + fmtUSD(L.anchor) + '</div>' +
        '<div class="asof">' + dhakaHHMM(L.anchorMs) + ' ঢাকার আপডেট · ' + anchorSrcLine + '</div></div>' +
      '<div class="cutbox live"><div class="cutbox-lbl">এখনকার আনুমানিক কাটঅফ (লাইভ)</div>' +
        '<div class="big">' + fmtUSD(L.cutoffNow) + '</div>' +
        '<div class="asof">Binance-এর চেয়ে <b>+' + fmtUSD(Math.max(0, diff), 2) + ' বেশি</b> — গত ' + L.minsCovered + ' মিনিটে ' + fmtUSD(L.addedVol) + ' ভলিউম যোগ হয়েছে বলে</div></div>' +
    '</div>' +
    '<div class="lbl">Rank #' + fmtNum(L.topN) + ' · ' + EST_LABEL + '</div>' +
    '<div class="asof">স্ন্যাপশটের পর যোগ হওয়া Alpha ভলিউম: <b>' + fmtUSD(L.addedVol) + '</b> (গত ' + L.minsCovered + ' মিনিটে)' +
    ' · এর মধ্যে কেনা (০.৫ ধরে): <b>' + fmtUSD(L.addedBuys) + '</b></div>' +
    '<div class="asof">বৃদ্ধির হার: <b>+' + fmtUSD(L.ratePerMin, 2) + '/মিনিট</b>' +
    ' · এই হারে ডেডলাইনে (' + fmtDhaka(p.end) + ') অনুমান: <b>' + fmtUSD(L.projected) + '</b></div>' +
    (L.multiplier !== 1 ? '<div class="asof">মাল্টিপ্লায়ার ' + L.multiplier + 'x প্রয়োগ করা হয়েছে।</div>'
      : '<div class="asof">মাল্টিপ্লায়ার-ছাড়া হিসাব (দিনের মাল্টিপ্লায়ার জানা নেই; CT-র Day 7 = 1.0x)।</div>') +
    (L.note ? '<div class="asof">নোট: ' + esc(L.note) + '</div>' : '') +
    '<div class="asof">শেষ আপডেট: ' + dhakaHHMM(L.updatedAt) + ' ঢাকা (প্রতি ৬০ সেকেন্ডে)</div>';
}

/* ---------- INTRA-HOUR LIVE VOLUME ----------
 * Binance's leaderboard updates once an hour, on the hour. Between two
 * updates Rahim wants the FULL volume of the current hour, minute by
 * minute, and an idea of what the next hourly update is likely to show.
 * Anchor = the most recent top-of-the-hour snapshot — whatever the hour
 * is (12:00, 09:00, 14:00 — always floor(now / 1h); Dhaka hour
 * boundaries are the same as UTC ones, UTC+6 has no DST); the projection
 * target is always the next top of the hour. Volume since the snapshot =
 * sum of 1m klines from the hour boundary to now (the forming candle's
 * partial volume counts too — it already happened). The projection
 * assumes the current per-minute rate holds until the next boundary.
 * Everything is labelled estimate — the real cutoff is only in the
 * Binance app. Same 1m data as the live cutoff and the chart, so the
 * three never disagree.
 */
function computeIntraHour(item, h1, m1, liveOut) {
  var sym = item.comp.symbol, p = item.period;
  var topN = item.comp.top_n || 2000;
  var nowMs = Date.now();
  var startMs = new Date(p.start).getTime();
  var boundaryMs = Math.floor(nowMs / 3600000) * 3600000; /* most recent top of the hour */
  var nextMs = boundaryMs + 3600000;
  var mult = (p.multiplier !== undefined && p.multiplier !== null) ? p.multiplier : 1;
  var out = { updatedAt: nowMs, topN: topN, boundaryMs: boundaryMs, nextMs: nextMs, multiplier: mult };

  /* --- cutoff anchored at the hour boundary --- */
  var anchorVal = null, anchorSrc = 'estimate';
  var manual = manualAnchor(sym, p.label);
  if (manual && Math.abs(new Date(manual.t).getTime() - boundaryMs) <= 60000) {
    anchorVal = manual.v; anchorSrc = 'manual';
  } else if (liveOut && liveOut.anchorSrc === 'estimate' && Math.abs(liveOut.anchorMs - boundaryMs) <= 1000) {
    anchorVal = liveOut.anchor; /* live cutoff's estimate anchor IS the hour boundary */
  } else {
    var anchorVol = 0, rows = 0;
    (h1 || []).forEach(function (row) {
      if (row.closeMs >= startMs && row.closeMs < boundaryMs) { anchorVol += row.qv; rows++; }
    });
    if (rows > 0) anchorVal = anchorVol * BUY_SHARE * mult / topN;
  }
  if (anchorVal === null) {
    /* Period started inside this hour (or no completed hour yet): the
       boundary anchor is 0 — everything so far is this hour's volume. */
    anchorVal = 0;
    out.note = 'পিরিয়ড এই ঘণ্টার ভেতরে শুরু হয়েছে, তাই ঘণ্টার শুরুর অ্যাঙ্কর ০ ধরা হয়েছে।';
  }
  out.anchor = anchorVal; out.anchorSrc = anchorSrc;

  /* --- 1m candles inside this hour (boundary -> now, forming candle included) --- */
  var mins = [];
  (m1 || []).forEach(function (row) {
    if (row.t >= boundaryMs && row.t <= nowMs) mins.push(row);
  });
  mins.sort(function (a, b) { return a.t - b.t; });
  var elapsedMin = Math.max(0, (nowMs - boundaryMs) / 60000);
  var minsElapsed = Math.floor(elapsedMin);
  var minsLeft = Math.max(0, 60 - minsElapsed);
  var volSince = 0, cum = [];
  mins.forEach(function (row) {
    volSince += row.qv;
    cum.push({ t: row.t, vol: row.qv, cumDelta: volSince * BUY_SHARE * mult / topN });
  });
  var buysSince = volSince * BUY_SHARE * mult;
  var deltaSince = buysSince / topN;
  var rateVolPerMin = elapsedMin > 0.5 ? volSince / elapsedMin : 0;
  var rateCutoffPerMin = rateVolPerMin * BUY_SHARE * mult / topN;
  var complete = mins.filter(function (row) { return row.closeMs <= nowMs; });
  var lastMinVol = complete.length ? complete[complete.length - 1].qv : 0;
  var last5 = complete.slice(-5);
  var last5Avg = last5.length ? last5.reduce(function (s, r) { return s + r.qv; }, 0) / last5.length : 0;
  var projectedVol = volSince + rateVolPerMin * minsLeft;
  var projectedCutoff = anchorVal + projectedVol * BUY_SHARE * mult / topN;
  out.mins = cum;
  out.volSince = volSince; out.buysSince = buysSince; out.deltaSince = deltaSince;
  out.cutoffNow = anchorVal + deltaSince;
  out.rateVolPerMin = rateVolPerMin; out.rateCutoffPerMin = rateCutoffPerMin;
  out.lastMinVol = lastMinVol; out.last5Avg = last5Avg;
  out.minsElapsed = minsElapsed; out.minsLeft = minsLeft;
  out.projectedVol = projectedVol; out.projectedCutoff = projectedCutoff;
  out.projectedDelta = projectedCutoff - anchorVal;
  intraHour[sym] = out;
  renderIntraHour(item);
}
function renderIntraHour(item) {
  var body = document.getElementById('intrahour-body-' + item.comp.symbol);
  if (!body) return;
  var sym = item.comp.symbol;
  var H = intraHour[sym];
  if (!H) { body.innerHTML = '<p class="muted">ঘণ্টার ভেতরের ভলিউম হিসাব হচ্ছে…</p>'; return; }
  if (H.err) { body.innerHTML = '<p class="muted">' + esc(H.err) + '</p>'; return; }
  var pct = Math.min(100, Math.round(H.minsElapsed / 60 * 100));
  var anchorLine = H.anchorSrc === 'manual'
    ? 'ঘণ্টার শুরুর অ্যাঙ্কর (' + dhakaHHMM(H.boundaryMs) + ' ঢাকা, আপনার লেখা Binance সংখ্যা): <b>' + fmtUSD(H.anchor) + '</b>'
    : 'ঘণ্টার শুরুর অ্যাঙ্কর (' + dhakaHHMM(H.boundaryMs) + ' ঢাকা পর্যন্ত, ১ ঘণ্টার klines থেকে): <b>' + fmtUSD(H.anchor) + '</b>';
  var maxVol = 0;
  H.mins.forEach(function (m) { if (m.vol > maxVol) maxVol = m.vol; });
  var bars = H.mins.length ? H.mins.map(function (m) {
    var w = maxVol > 0 ? Math.max(2, Math.round(m.vol / maxVol * 100)) : 0;
    return '<div class="ih-min"><span class="tm">' + dhakaHHMM(m.t) + '</span>' +
      '<span class="bar" title="কাটঅফে যোগ (এই মিনিট পর্যন্ত): +' + fmtUSD(m.cumDelta, 2) + '"><i style="width:' + w + '%"></i></span>' +
      '<span class="vl">' + fmtUSD(m.vol) + '</span></div>';
  }).join('') : '<p class="muted">এই ঘণ্টায় এখনো ১ মিনিটের ডেটা আসেনি — ঘণ্টা সবে শুরু হয়েছে।</p>';
  body.innerHTML =
    '<div class="lbl">Binance-এর শেষ আপডেট: <b>' + dhakaHHMM(H.boundaryMs) + ' ঢাকা</b> · পরের আপডেট: <b>' + dhakaHHMM(H.nextMs) + ' ঢাকা</b> — আনুমানিক</div>' +
    '<div class="lbl">এই ঘণ্টায় পার হয়েছে <b>' + H.minsElapsed + ' মিনিট</b>, বাকি <b>' + H.minsLeft + ' মিনিট</b></div>' +
    '<div class="ih-prog"><i style="width:' + pct + '%"></i></div>' +
    '<div class="lbl">' + anchorLine + '</div>' +
    '<div class="lbl">এই ঘণ্টায় এখন পর্যন্ত Alpha ভলিউম:</div>' +
    '<div class="big">' + fmtUSD(H.volSince) + '</div>' +
    '<div class="asof">এর মধ্যে কেনা (০.৫ ধরে): <b>' + fmtUSD(H.buysSince) + '</b> → কাটঅফ বেড়েছে <b>+' + fmtUSD(H.deltaSince, 2) + '</b></div>' +
    '<div class="lbl">এখনকার কাটঅফ (ঘণ্টার অ্যাঙ্কর + এই ঘণ্টার বৃদ্ধি):</div>' +
    '<div class="big2">' + fmtUSD(H.cutoffNow) + '</div>' +
    '<div class="asof">গতি: গড়ে <b>' + fmtUSD(H.rateVolPerMin) + '/মিনিট</b> (এই ঘণ্টায়) · শেষ ১ মিনিট: <b>' + fmtUSD(H.lastMinVol) + '</b> · শেষ ৫ মিনিটের গড়: <b>' + fmtUSD(H.last5Avg) + '/মিনিট</b></div>' +
    '<div class="lbl">পরের আপডেটে (' + dhakaHHMM(H.nextMs) + ' ঢাকা) অনুমান — এই হারে চললে:</div>' +
    '<div class="big2">' + fmtUSD(H.projectedCutoff) + ' <span class="asof">(ভলিউম ~' + fmtUSD(H.projectedVol) + ' · অ্যাঙ্কর থেকে +' + fmtUSD(H.projectedDelta, 2) + ')</span></div>' +
    '<div class="lbl">Rank #' + fmtNum(H.topN) + ' · ' + EST_LABEL + '</div>' +
    (H.multiplier !== 1 ? '<div class="asof">মাল্টিপ্লায়ার ' + H.multiplier + 'x প্রয়োগ করা হয়েছে।</div>' : '') +
    (H.note ? '<div class="asof">নোট: ' + esc(H.note) + '</div>' : '') +
    '<div class="asof">প্রতি মিনিটের ভলিউম (এই ঘণ্টায়):</div>' +
    '<div class="ih-mins">' + bars + '</div>' +
    '<div class="asof">শেষ আপডেট: ' + dhakaHHMM(H.updatedAt) + ' ঢাকা (প্রতি ৬০ সেকেন্ডে) · প্রজেকশন ধরে নেয় এখনকার গড় হার বাকি মিনিটগুলোতেও চলবে।</div>';
}

/* ---------- live: Binance Alpha API (ticker) ---------- */
function fetchLive(item) {
  var sym = item.comp.symbol;
  var pair = resolvePair(sym);
  var box = document.getElementById('live-' + sym);
  if (!pair || !pair.alphaId) {
    if (box) box.querySelector('p').textContent = 'এই টোকেনের Alpha ID পাওয়া যায়নি — স্ন্যাপশটের সংখ্যাই দেখুন।';
    return;
  }
  var quotes = pair.quote ? [pair.quote] : ['USDT', 'USDC'];
  var chain = Promise.resolve(null);
  quotes.forEach(function (q) {
    chain = chain.then(function (d) {
      if (d) return d;
      return fetch(ALPHA_TICKER + pair.alphaId + q).then(function (r) { return r.json(); })
        .then(function (j) { return j.data || null; })
        .catch(function () { return null; });
    });
  });
  chain.then(function (d) {
    var qv = d ? parseFloat(d.quoteVolume) : NaN;
    if (isNaN(qv)) throw new Error('bad ticker');
    live[sym] = {
      price: parseFloat(d.lastPrice),
      chgPct: parseFloat(d.priceChangePercent),
      vol24h: qv,
      trades: parseInt(d.count, 10),
      at: Date.now()
    };
  }).catch(function () {
    live[sym] = { err: true, at: Date.now() };
  }).then(function () { renderLive(sym); });

  fetchCandles(sym, '1m', 60).then(function (rows) {
    if (rows && rows.length) {
      /* Current clock hour only (e.g. 14:00 -> now): sum 1m candles whose
         open time is at/after this hour's start, not a rolling 60 minutes. */
      var nowMs = Date.now();
      var hourStartMs = nowMs - (nowMs % 3600000);
      var sum = 0, n = 0;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].t >= hourStartMs) { sum += rows[i].qv; n++; }
      }
      lastHourVol[sym] = sum;
      lastHourMeta[sym] = { mins: n, hourLabel: dhakaHHMM(hourStartMs) };
    }
    renderLive(sym);
  });
}
function renderLive(sym) {
  var box = document.getElementById('live-' + sym);
  if (!box) return;
  var L = live[sym];
  var dot = '<span class="dot' + ((L && !L.err) ? '' : ' off') + '"></span>';
  var head = '<h4>' + dot + 'লাইভ — Binance Alpha API (ব্রাউজার থেকে, প্রতি ৬০ সেকেন্ডে)</h4>';
  if (!L) { box.innerHTML = head + '<p class="muted">লাইভ ডেটা লোড হচ্ছে…</p>'; return; }
  if (L.err) {
    box.innerHTML = head + '<p class="muted">লাইভ ডেটা এখন পাওয়া যাচ্ছে না। স্ন্যাপশটের সংখ্যা উপরে দেখুন।</p>';
    return;
  }
  var chgCls = (L.chgPct >= 0) ? 'up' : 'down';
  var chgTxt = (L.chgPct >= 0 ? '+' : '') + (isNaN(L.chgPct) ? '—' : L.chgPct.toFixed(2) + '%');
  var lh = lastHourVol[sym];
  box.innerHTML = head +
    '<div class="liverow">' +
      '<span>দাম: <b>' + fmtUSD(L.price, 4) + '</b> <span class="' + chgCls + '">(' + chgTxt + ' / ২৪ঘ)</span></span>' +
      '<span>Alpha ২৪ঘ ভলিউম: <b>' + fmtUSD(L.vol24h) + '</b></span>' +
      '<span>২৪ঘ ট্রেড: <b>' + fmtNum(L.trades) + '</b></span>' +
      (lh !== undefined ? '<span>এই ঘণ্টার ভলিউম' + (lastHourMeta[sym] ? ' (' + lastHourMeta[sym].hourLabel + ' \u2192 এখন, ' + lastHourMeta[sym].mins + ' মিনিটে)' : '') + ': <b>' + fmtUSD(lh) + '</b></span>' : '') +
    '</div>' +
    '<p class="chart-cap">শেষ আপডেট: ' +
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(L.at)) + ' ঢাকা</p>';
}

/* ---------- LIVE TRADING CHART (Lightweight Charts, MIT) ---------- */
function initChart() {
  if (chartState.ready) return true;
  if (typeof LightweightCharts === 'undefined') return false;
  var el = document.getElementById('mainChart');
  if (!el) return false;
  var chart = LightweightCharts.createChart(el, {
    width: el.clientWidth || 600,
    height: 300,
    layout: { textColor: '#445', background: { color: '#ffffff' } },
    grid: { vertLines: { color: '#eef1f6' }, horzLines: { color: '#eef1f6' } },
    timeScale: { timeVisible: true, secondsVisible: false },
    rightPriceScale: { borderColor: '#d5dce8' }
  });
  var candleSeries = chart.addCandlestickSeries({
    upColor: '#146c2e', downColor: '#9b1c1c',
    wickUpColor: '#146c2e', wickDownColor: '#9b1c1c', borderVisible: false
  });
  var volSeries = chart.addHistogramSeries({
    priceFormat: { type: 'volume' }, priceScaleId: ''
  });
  chart.priceScale('').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
  chartState.chart = chart;
  chartState.candleSeries = candleSeries;
  chartState.volSeries = volSeries;
  chartState.ready = true;
  window.addEventListener('resize', function () {
    if (chartState.chart) chartState.chart.applyOptions({ width: el.clientWidth || 600 });
  });
  return true;
}
function fetchTokenList() {
  fetch(ALPHA_TOKEN_LIST).then(function (r) { return r.json(); }).then(function (j) {
    var rows = (j && j.data) || [];
    tokenMap = {};
    rows.forEach(function (t) {
      if (t && t.symbol && t.alphaId) tokenMap[String(t.symbol).toUpperCase()] = { alphaId: t.alphaId, quote: null };
    });
    var dl = document.getElementById('tokenDatalist');
    if (dl) {
      dl.innerHTML = Object.keys(tokenMap).sort().map(function (s) {
        return '<option value="' + esc(s) + '">';
      }).join('');
    }
  }).catch(function () { /* datalist stays empty; competition tokens still work */ });
}
function populateChartTokens() {
  var sel = document.getElementById('chartToken');
  if (!sel) return;
  var running = activePeriods.filter(function (it) { return it.state === 'চলছে'; });
  var opts = running.map(function (it) {
    return '<option value="' + esc(it.comp.symbol) + '">' + esc(it.comp.symbol + ' — ' + it.period.label) + '</option>';
  }).join('');
  sel.innerHTML = opts || '<option value="">কোনো চলমান কম্পিটিশন নেই</option>';
  if (!chartState.sym && running.length) chartState.sym = running[0].comp.symbol;
  if (chartState.sym) sel.value = chartState.sym;
}
function setChartToken(sym) {
  sym = String(sym || '').toUpperCase().trim();
  if (!sym) return;
  if (!resolvePair(sym)) {
    var st = document.getElementById('chartStatus');
    if (st) st.textContent = sym + ' — এই টোকেন Alpha-তে পাওয়া যায়নি। সিম্বল ঠিক করে আবার চেষ্টা করুন।';
    return;
  }
  chartState.sym = sym;
  var sel = document.getElementById('chartToken');
  if (sel) sel.value = sym;
  refreshChart();
}
function setChartInterval(iv) {
  chartState.interval = iv;
  var btns = document.querySelectorAll('#ivRow button');
  for (var i = 0; i < btns.length; i++) {
    btns[i].classList.toggle('active', btns[i].getAttribute('data-iv') === iv);
  }
  refreshChart();
}
function refreshChart() {
  if (!chartState.sym) return;
  var sym = chartState.sym, iv = chartState.interval;
  var limit = iv === '1m' ? 120 : iv === '5m' ? 120 : iv === '15m' ? 96 : 120;
  var statusEl = document.getElementById('chartStatus');
  fetchCandles(sym, iv, limit).then(function (rows) {
    if (!rows || !rows.length) {
      if (statusEl) statusEl.textContent = sym + ' — চার্টের ডেটা পাওয়া যাচ্ছে না। একটু পরে আবার চেষ্টা হবে।';
      return;
    }
    if (!initChart()) {
      if (statusEl) statusEl.textContent = 'চার্ট লাইব্রেরি লোড হয়নি — ইন্টারনেট চেক করে পেজ রিফ্রেশ করুন।';
      return;
    }
    var candles = rows.map(function (r) {
      return { time: Math.floor(r.t / 1000), open: r.o, high: r.h, low: r.l, close: r.c };
    });
    var vols = rows.map(function (r) {
      return { time: Math.floor(r.t / 1000), value: r.qv,
               color: r.c >= r.o ? 'rgba(20,108,46,0.5)' : 'rgba(155,28,28,0.5)' };
    });
    chartState.candleSeries.setData(candles);
    chartState.volSeries.setData(vols);
    chartState.chart.timeScale().scrollToRealTime();
    if (statusEl) {
      statusEl.textContent = sym + ' · ' + iv + ' ক্যান্ডেল · শেষ আপডেট ' + dhakaHHMM(Date.now()) +
        ' ঢাকা · ডেটা: Binance Alpha klines (লাইভ, প্রতি ৬০ সেকেন্ডে)';
    }
  });
}

/* ---------- main loop ---------- */
function loadData() {
  fetch(DATA_URL + '?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (json) {
    var changed = !DATA || DATA.updated_at !== json.updated_at;
    DATA = json;
    buildActive();
    renderStatus();
    if (changed) {
      lastUpdatedAt = json.updated_at;
      renderActive();
      renderHistory();
      renderSelect();
      populateChartTokens();
      checkEligibility();
    }
    activePeriods.forEach(function (item) {
      fetchLive(item);
      if (item.state === 'চলছে') computeLiveCutoff(item);
    });
    if (chartState.sym) refreshChart();
    updateLiveBadge();
  }).catch(function () {
    var box = document.getElementById('activeList');
    if (!DATA) box.innerHTML = '<p class="muted">competitions.json লোড করা যায়নি — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।</p>';
  });
}
function updateLiveBadge() {
  var b = document.getElementById('liveBadge');
  var ok = Object.keys(live).some(function (k) { return live[k] && !live[k].err; });
  var any = Object.keys(live).length > 0;
  if (ok) { b.textContent = 'লাইভ: চালু (প্রতি ৬০ সেকেন্ডে)'; b.classList.remove('off'); }
  else if (any) { b.textContent = 'লাইভ: পাওয়া যাচ্ছে না'; b.classList.add('off'); }
}
function tickCountdowns() {
  var els = document.querySelectorAll('[data-cd]');
  for (var i = 0; i < els.length; i++) els[i].textContent = countdownText(els[i].getAttribute('data-cd'));
}

document.getElementById('compSelect').addEventListener('change', checkEligibility);
document.getElementById('myVol').addEventListener('input', checkEligibility);
document.getElementById('chartToken').addEventListener('change', function (e) { setChartToken(e.target.value); });
document.getElementById('chartOtherBtn').addEventListener('click', function () {
  setChartToken(document.getElementById('chartOther').value);
});
document.getElementById('chartOther').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); setChartToken(e.target.value); }
});
document.querySelectorAll('#ivRow button').forEach(function (btn) {
  btn.addEventListener('click', function () { setChartInterval(btn.getAttribute('data-iv')); });
});
fetchTokenList();
loadData();
setInterval(loadData, REFRESH_MS);
setInterval(tickCountdowns, 1000);
