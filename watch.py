#!/usr/bin/env python3
"""Binance Alpha trading competition watcher.

Runs every 5 minutes on GitHub Actions (cron "*/5 * * * *" in
.github/workflows/watch.yml -- the GitHub Actions minimum; every 1 minute
is not possible). Checks Binance's official announcements for new Alpha
trading competitions, parses periods / prize pool / per-person reward from
the announcement text, and updates competitions.json.

competitions.json is the SINGLE SOURCE OF TRUTH: the tracker page reads the
live competitions AND the history from it; no history lives only in the
page. The workflow commits competitions.json only when something actually
changed.

It also tracks an ESTIMATED leaderboard cutoff for every active period.
The volume source is Binance's own Alpha API: the ticker's 24h quoteVolume
is the Alpha venue's own volume (the venue whose buys count for the
competition), and 1h/1m klines give the exact volume since any hour, so the
cutoff is tracked minute-by-minute between Binance's hourly leaderboard
updates, using exactly the same formula as the tracker page:

    elapsed_days   = max(0.05, (now - period start) / 86400)
    est_buy_volume = alpha_vol24h_usd * elapsed_days * 0.5
    est_cutoff     = est_buy_volume / top_n

0.5 is the buy share: CMC reports no buy/sell split, and Alpha volume is
roughly half buys (farmers buy then sell), so half of Alpha volume is
treated as buys. Because today's 24h volume is usually higher than the
round's early days, this is an UPPER-BOUND ESTIMATE, not Binance's real
cutoff: the real final cutoff exists only inside the logged-in Binance app
and is never published anywhere. When a period ends, its last estimated
cutoff (the final one computed while the period was still active) is moved
into the "history" array (newest first, capped at 10). Periods that ended
before cutoff tracking existed get no auto history entry -- those rounds
were verified by hand and backfilled into the history array instead.

Why Binance Alpha volume, not DexScreener: DexScreener only lists tiny
Uniswap pools and misses the PancakeSwap Infinity pool that carries ~99%
of on-chain volume, and on-chain volume itself is a small fraction of
Alpha-internal volume (CT: ~$1.1M/day on-chain vs ~$190M/day on Alpha,
verified 2026-12-03). The Alpha API ticker reports the venue's own volume
directly (CMC's Binance Alpha pair volume is the same number one step
removed -- it is kept as the first fallback). Klines give the exact volume
since any hour, so the round total is summed from 1h klines, not
extrapolated from today's 24h volume. Fallbacks, in order: CoinMarketCap
Binance Alpha pairs, GeckoTerminal on-chain DEX volume (all pools incl.
Infinity), then DexScreener summed pairs. If all fail, the cutoff is left
null so the page
shows "পাওয়া যায়নি" instead of a made-up number. Nothing here scrapes
Binance Square or logs in to Binance. What the watcher never does: no
Binance login, no password/OTP, no scraping of Binance Square, no invented
numbers -- missing data stays null so the page shows "পাওয়া যায়নি".

Only the standard library is used, so no dependencies need installing.
"""
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

LIST_URL = "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query"
DETAIL_URL = "https://www.binance.com/bapi/composite/v1/public/cms/article/detail/query"
LATEST_URL = "https://www.binance.com/en/support/announcement/latest-activities"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Content-Type": "application/json",
    "Accept": "application/json",
}
OUT = "competitions.json"

# --- Cutoff estimation (public on-chain data, same method as the tracker page) ---
DEX_TOKEN_URL = "https://api.dexscreener.com/latest/dex/tokens/{address}"
DEX_SEARCH_URL = "https://api.dexscreener.com/latest/dex/search?q={symbol}"
DEX_HEADERS = {
    "User-Agent": "alpha-competition-watcher/1.0 "
                  "(+https://github.com/rahimmollaid/alpha-competition-watcher)",
}
# Contract addresses of Alpha tokens on BNB Chain (same as the tracker page).
# New tokens are resolved automatically via DexScreener search.
TOKEN_ADDRESSES = {
    "PIEVERSE": "0x0E63B9C287E32A05E6b9AB8ee8dF88A2760225A9",
    "CT": "0x0A092E544DA31150b439a1aAA1A3a2214a867F46",
    "RIVER": "0xdA7AD9dea9397cffdDAE2F8a052B82f1484252B3",
    "XDP": "0x07b3D902783c3C12b077508c3B5c00113d1291D0",
}
# CoinMarketCap slugs (for the Binance Alpha volume lookup) and chains
# (for the GeckoTerminal on-chain fallback). New tokens are resolved by
# guessing the slug from the announcement name and verifying the symbol.
CMC_SLUGS = {
    "CT": "concrete",
    "RIVER": "river",
    "PIEVERSE": "pieverse",
    "XDP": "doppler-finance",
}
TOKEN_CHAINS = {
    "CT": "bsc",
    "RIVER": "bsc",
    "PIEVERSE": "bsc",
    "XDP": "base",
}
CMC_PAIRS_URL = ("https://api.coinmarketcap.com/data-api/v3/cryptocurrency/"
                 "market-pairs/latest?slug={slug}&start=1&limit=100&category=spot"
                 "&centerType=all&sort=cmc_rank_advanced")
GECKO_TOKEN_URL = "https://api.geckoterminal.com/api/v2/networks/{chain}/tokens/{address}"
# --- Binance's own official Alpha API (primary volume source, no key) ---
# Verified live 2026-12-03: ticker quoteVolume for CT (ALPHA_1228USDT) was
# $191.7M/24h, matching CMC's $190.7M/day -- CMC gets it from Binance, so
# we fetch it direct now. The ticker's quoteVolume IS the Alpha venue's
# 24h volume (the venue whose buys count). Klines give per-hour / per-minute
# volume for the trend and the exact round total. NOTE: klines' taker-buy
# fields equal total volume, so no buy/sell split is claimed from them; the
# 0.5 buy share stays an assumption. There is NO public endpoint for the
# competition leaderboard / cutoff -- the cutoff stays an estimate.
ALPHA_LIST_URL = ("https://www.binance.com/bapi/defi/v1/public/wallet-direct/"
                  "buw/wallet/cex/alpha/all/token/list")
ALPHA_TICKER_URL = ("https://www.binance.com/bapi/defi/v1/public/alpha-trade/"
                    "ticker?symbol={symbol}")
ALPHA_KLINES_URL = ("https://www.binance.com/bapi/defi/v1/public/alpha-trade/"
                    "klines?symbol={symbol}&interval={interval}&limit={limit}")
# alphaId per symbol, verified 2026-12-03 from the token list (fallback if
# the list lookup fails; watch.py also resolves + remembers alpha_id per
# competition from the live list).
ALPHA_IDS = {
    "CT": "ALPHA_1228",
    "RIVER": "ALPHA_381",
    "PIEVERSE": "ALPHA_469",
    "XDP": "ALPHA_1214",
}
_ALPHA_LIST_CACHE = None
CMC_HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; alpha-competition-watcher/1.0)"}
CUTOFF_METHOD = ("Binance Alpha API volume (1h klines summed from period start) "
                 "x 0.5 (buy share) / top_n; UPPER-BOUND estimate from public "
                 "data, NOT the official Binance cutoff (CoinMarketCap fallback)")
HISTORY_LIMIT = 10


def http_json(method, url, payload=None, timeout=25):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=HEADERS, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))

def http_text(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": HEADERS["User-Agent"]})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")

def strip_tags(html):
    text = re.sub(r"<script.*?</script>", " ", html, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"&nbsp;|&#160;", " ", text)
    return re.sub(r"\s+", " ", text)

def list_announcements():
    """Return [{code, title}] of recent official announcements."""
    try:
        res = http_json("POST", LIST_URL, {"type": 1, "pageNo": 1, "pageSize": 20})
        arts = (res.get("data") or {}).get("articles") or []
        out = [{"code": a.get("code"), "title": a.get("title", "")}
               for a in arts if a.get("code")]
        if out:
            return out
    except Exception as e:
        print("CMS list API failed:", e, file=sys.stderr)
    # Fallback: scrape the latest-activities page for announcement links.
    html = http_text(LATEST_URL)
    found, seen = [], set()
    for m in re.finditer(r"/support/announcement/detail/([0-9a-f]{32})[^>]*>([^<]{5,200})<",
                         html):
        code, title = m.group(1), m.group(2).strip()
        if code not in seen:
            seen.add(code)
            found.append({"code": code, "title": title})
    return found

def detail_text(code):
    try:
        res = http_json("POST", DETAIL_URL, {"articleCode": code})
        body = ((res.get("data") or {}).get("body")) or ""
        if body:
            return strip_tags(body)
    except Exception as e:
        print(f"detail API failed for {code}:", e, file=sys.stderr)
    html = http_text(f"https://www.binance.com/en/support/announcement/detail/{code}")
    return strip_tags(html)


PERIOD_RE = re.compile(
    r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \(UTC\) to (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \(UTC\)")
POOL_RE = re.compile(
    r"share\s+([\d,]+)\s+([A-Za-z]+)\s+tokens?\s+equally\s+\(=\s*([\d,]+)\s+[A-Za-z]+\s+per user\)")
TOPN_RE = re.compile(r"top\s+([\d,]+)\s+users")

def parse_competition(code, title, text):
    m = re.search(r"Trade\s+(.+?)\s+\((\w+)\)", title)
    if not m:
        m = re.search(r"Trade\s+(\w+)", title)
        if not m:
            return None
        name, symbol = m.group(1), m.group(1)
    else:
        name, symbol = m.group(1).strip(), m.group(2).upper()
    periods = []
    for i, (s, e) in enumerate(PERIOD_RE.findall(text)):
        periods.append({"label": f"Period {i + 1}",
                        "start": s.replace(" ", "T") + ":00Z",
                        "end": e.replace(" ", "T") + ":00Z"})
    if not periods:
        return None
    pool = per = None
    pm = POOL_RE.search(text)
    if pm:
        pool = int(pm.group(1).replace(",", ""))
        per = int(pm.group(3).replace(",", ""))
    topn = 2000
    tm = TOPN_RE.search(text)
    if tm:
        topn = int(tm.group(1).replace(",", ""))
    if pool and not per:
        per = pool // topn
    return {
        "symbol": symbol,
        "name": name,
        "periods": periods,
        "pool": pool,
        "per_person": per,
        "top_n": topn,
        "announcement_url": f"https://www.binance.com/en/support/announcement/detail/{code}",
        "announcement_code": code,
    }

def status_of(comp, now):
    starts = [p["start"] for p in comp["periods"]]
    ends = [p["end"] for p in comp["periods"]]
    if any(s <= now <= e for s, e in zip(starts, ends)):
        return "active"
    if all(now < s for s in starts):
        return "upcoming"
    return "ended"


# --- Cutoff estimation helpers ---

def parse_iso(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)

def dex_http_json(url, timeout=20):
    req = urllib.request.Request(url, headers=DEX_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))

def dex_token_stats(address):
    """(vol24h_usd, buys24h, sells24h) summed over all DEX pairs, or None."""
    try:
        data = dex_http_json(DEX_TOKEN_URL.format(address=address))
    except Exception as e:
        print(f"DexScreener token lookup failed for {address}: {e}", file=sys.stderr)
        return None
    pairs = data.get("pairs") or []
    if not pairs:
        return None
    vol = sum((p.get("volume") or {}).get("h24") or 0 for p in pairs)
    buys = sum(((p.get("txns") or {}).get("h24") or {}).get("buys") or 0 for p in pairs)
    sells = sum(((p.get("txns") or {}).get("h24") or {}).get("sells") or 0 for p in pairs)
    return vol, buys, sells

def cmc_alpha_volume(slug):
    """(alpha_vol24h_usd, total_vol24h_usd, symbol) from CoinMarketCap, or None.

    Sums `volumeUsd` over the token's market pairs; the Alpha figure sums
    only pairs whose exchangeSlug is 'binance-alpha' -- the venue whose
    buys count for the competition. CMC's public web data API needs no key.
    Verified 2026-12-03: CT totals $327.9M/day, of which Binance Alpha
    $190.7M (58%); the rest is other exchanges and does NOT count.
    """
    try:
        req = urllib.request.Request(CMC_PAIRS_URL.format(slug=slug), headers=CMC_HEADERS)
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        print(f"CMC pairs lookup failed for {slug}: {e}", file=sys.stderr)
        return None
    d = data.get("data") or {}
    pairs = d.get("marketPairs") or []
    if not pairs:
        return None
    alpha = sum((p.get("volumeUsd") or 0) for p in pairs
                if (p.get("exchangeSlug") or "") == "binance-alpha")
    total = sum((p.get("volumeUsd") or 0) for p in pairs)
    if alpha <= 0:
        return None
    return alpha, total, (d.get("symbol") or "")

def gecko_token_stats(chain, address):
    """(vol24h_usd, buys24h, sells24h) from GeckoTerminal, or None.

    Fallback when CMC has no Binance Alpha pair: GeckoTerminal indexes all
    DEX pools including PancakeSwap Infinity, which DexScreener misses.
    """
    try:
        req = urllib.request.Request(
            GECKO_TOKEN_URL.format(chain=chain, address=address),
            headers={"User-Agent": DEX_HEADERS["User-Agent"]})
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        print(f"GeckoTerminal lookup failed for {address}: {e}", file=sys.stderr)
        return None
    attr = (data.get("data") or {}).get("attributes") or {}
    vol = ((attr.get("volume_usd") or {}).get("h24"))
    if vol is None:
        return None
    txns = (attr.get("transactions") or {}).get("h24") or {}
    return float(vol), int(txns.get("buys") or 0), int(txns.get("sells") or 0)

def resolve_cmc_slug(comp):
    """CoinMarketCap slug for a token, verifying the symbol matches.

    Known slugs first, then the slug remembered on the competition, then a
    guess from the announcement name (verified against CMC's symbol).
    Returns the slug or None.
    """
    slug = comp.get("cmc_slug") or CMC_SLUGS.get(comp["symbol"])
    if slug:
        return slug
    guess = re.sub(r"[^a-z0-9]+", "-", (comp.get("name") or "").lower()).strip("-")
    return guess or None

def resolve_token_address(symbol):
    """Find a token's BNB Chain contract address via DexScreener search.

    Prefers an exact symbol match on BNB Chain quoted in a stablecoin/WBNB.
    Returns the address or None.
    """
    try:
        data = dex_http_json(DEX_SEARCH_URL.format(symbol=symbol))
    except Exception as e:
        print(f"DexScreener search failed for {symbol}: {e}", file=sys.stderr)
        return None
    cands = []
    for p in data.get("pairs") or []:
        base = p.get("baseToken") or {}
        if (base.get("symbol") or "").upper() != symbol.upper():
            continue
        addr = base.get("address")
        if not addr:
            continue
        quote = (p.get("quoteToken") or {}).get("symbol") or ""
        liq = (p.get("liquidity") or {}).get("usd") or 0
        cands.append((0 if p.get("chainId") == "bsc" else 1,
                      0 if quote in ("USDT", "USDC", "WBNB", "BUSD") else 1,
                      -liq, addr))
    if not cands:
        return None
    cands.sort()
    return cands[0][3]

def ensure_token_address(comp):
    """Return the token's contract address, resolving + remembering it if new."""
    addr = comp.get("token_address") or TOKEN_ADDRESSES.get(comp["symbol"])
    if addr:
        comp["token_address"] = addr
        return addr
    addr = resolve_token_address(comp["symbol"])
    if addr:
        comp["token_address"] = addr
        print(f"resolved address for {comp['symbol']}: {addr}")
    else:
        print(f"no DexScreener address found for {comp['symbol']}; cutoff stays null",
              file=sys.stderr)
    return addr

def _f(v):
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def _i(v):
    try:
        return int(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def binance_alpha_token_list():
    """Full Alpha token list, cached for the run (688 tokens, 2026-12-03)."""
    global _ALPHA_LIST_CACHE
    if _ALPHA_LIST_CACHE is not None:
        return _ALPHA_LIST_CACHE
    try:
        req = urllib.request.Request(ALPHA_LIST_URL, headers={"User-Agent": HEADERS["User-Agent"]})
        with urllib.request.urlopen(req, timeout=25) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
        items = data.get("data") or []
        _ALPHA_LIST_CACHE = items if isinstance(items, list) else []
    except Exception as e:
        print(f"Binance Alpha token list failed: {e}", file=sys.stderr)
        _ALPHA_LIST_CACHE = []
    return _ALPHA_LIST_CACHE


def resolve_alpha_id(comp):
    """alphaId (e.g. ALPHA_1228 for CT) for a competition, resolving + remembering it."""
    aid = comp.get("alpha_id") or ALPHA_IDS.get(comp["symbol"])
    if aid:
        comp["alpha_id"] = aid
        return aid
    addr = (comp.get("token_address") or TOKEN_ADDRESSES.get(comp["symbol"]) or "").lower()
    tokens = binance_alpha_token_list()
    if addr:
        for t in tokens:
            if (t.get("contractAddress") or "").lower() == addr:
                comp["alpha_id"] = t.get("alphaId")
                return comp["alpha_id"]
    for t in tokens:
        if (t.get("symbol") or "").upper() == comp["symbol"].upper():
            comp["alpha_id"] = t.get("alphaId")
            return comp["alpha_id"]
    print(f"no alphaId found for {comp['symbol']}", file=sys.stderr)
    return None


def _binance_alpha_get(url):
    """(data, code) from a Binance Alpha public endpoint, or (None, None)."""
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": HEADERS["User-Agent"]})
        with urllib.request.urlopen(req, timeout=20) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
        return d.get("data"), d.get("code")
    except Exception as e:
        print(f"Binance Alpha request failed: {e}", file=sys.stderr)
        return None, None


def binance_alpha_ticker(alpha_id):
    """(quoteVolume24h_usd, lastPrice, trades24h, priceChangePct, quote) or None.

    The ticker's quoteVolume is the Binance Alpha venue's own 24h volume.
    Verified 2026-12-03: CT (ALPHA_1228USDT) quoteVolume $191.7M/day,
    lastPrice $0.1401, ~4.77M trades. CORS is open
    (access-control-allow-origin: *), so the browser calls the same
    endpoint directly.
    Quote asset: most Alpha pairs are USDT, but some (e.g. XDP on Base,
    ALPHA_1214) trade only against USDC -- the USDT ticker returns
    code -1121 "Invalid symbol" for them, so USDC is tried next.
    """
    for quote in ("USDT", "USDC"):
        d, code = _binance_alpha_get(
            ALPHA_TICKER_URL.format(symbol=alpha_id + quote))
        if not d:
            continue
        qv = _f(d.get("quoteVolume"))
        if qv and qv > 0:
            return qv, _f(d.get("lastPrice")), _i(d.get("count")), _f(d.get("priceChangePercent")), quote
    print(f"Binance Alpha ticker failed for {alpha_id}", file=sys.stderr)
    return None


def binance_alpha_klines(alpha_id, interval="1h", limit=24):
    """[[closeTime_ms, quoteVolume], ...] for the trend, or None.

    Kline fields (Binance format): [openTime, open, high, low, close,
    volume, closeTime, quoteVolume, trades, takerBuyBase, takerBuyQuote, ...].
    The taker-buy fields equal total volume here, so no buy/sell split is
    derived from klines -- the 0.5 buy share stays an assumption.
    Quote asset: USDT first, USDC fallback (see binance_alpha_ticker).
    Verified 2026-12-03 ~14:00 Dhaka (CT, 1m klines): last 60m
    $1,270,137.20, last 30m $708,106.24, last 15m $355,607.11, last 5m
    $112,242.67 (cutoff +$28.06 / +$88.90 / +$177.03 / +$317.53 at top 2000).
    """
    for quote in ("USDT", "USDC"):
        rows, code = _binance_alpha_get(
            ALPHA_KLINES_URL.format(symbol=alpha_id + quote, interval=interval, limit=limit))
        if not rows:
            continue
        out = []
        for row in rows:
            try:
                out.append([int(row[6]), round(float(row[7]), 2)])
            except (TypeError, ValueError, IndexError):
                continue
        if out:
            return out
    print(f"Binance Alpha klines failed for {alpha_id}", file=sys.stderr)
    return None


def binance_alpha_round_volume(alpha_id, start_dt, now_dt):
    """Total Alpha quote volume from period start to now (USD), or None.

    Sums 1h klines from the period start to the last completed hour, plus
    1m klines for the current partial hour -- the exact cumulative volume,
    not an extrapolation from today's 24h volume.
    """
    start_ms = int(start_dt.timestamp() * 1000)
    now_ms = int(now_dt.timestamp() * 1000)
    hours = int((now_ms - start_ms) // 3600000) + 1
    rows = binance_alpha_klines(alpha_id, "1h", min(max(hours, 1), 1000))
    if not rows:
        return None
    total = 0.0
    last_hour_close = None
    for close_ms, qv in rows:
        if close_ms < start_ms or close_ms > now_ms:
            continue
        total += qv
        last_hour_close = close_ms
    mins = binance_alpha_klines(alpha_id, "1m", 60)
    if mins:
        for close_ms, qv in mins:
            if last_hour_close is None:
                if close_ms >= start_ms:
                    total += qv
            elif close_ms > last_hour_close:
                total += qv
    return total if total > 0 else None


def estimate_cutoff(comp, period, now_dt):
    """(estimated cutoff USD, meta dict) for one active period, or (None, None).

    Primary source: Binance's own Alpha API. The round's Alpha volume is
    summed from 1h klines (period start -> last completed hour) plus 1m
    klines for the current partial hour -- the exact cumulative volume, not
    an extrapolation from today's 24h volume. The ticker's 24h quoteVolume
    is kept as a cross-check and as the fallback when klines fail.
    DexScreener is NOT used as primary: it only lists tiny Uniswap pools
    and misses the PancakeSwap Infinity pool carrying ~99% of on-chain
    volume, and on-chain volume itself is a small fraction of Alpha-internal
    volume (CT: ~$1.1M/day on-chain vs ~$190M/day on Alpha, verified
    2026-12-03).

    Formula (same shape as the tracker page):
        est_buy_volume = round_alpha_volume_usd * 0.5
        est_cutoff     = est_buy_volume / top_n
    0.5 is the buy share (neither Binance klines nor CMC report a real
    buy/sell split -- klines' taker-buy fields equal total volume; Alpha
    volume is roughly half buys, farmers buy then sell). This is an UPPER
    BOUND, not the real cutoff. Fallbacks, in order: Binance ticker x
    elapsed days, CoinMarketCap Binance Alpha pairs, GeckoTerminal on-chain
    volume, then DexScreener summed pairs.
    """
    start = parse_iso(period["start"])
    elapsed = max(0.05, (now_dt - start).total_seconds() / 86400.0)
    top_n = comp.get("top_n") or 2000
    # Primary: Binance Alpha API -- exact round volume from klines.
    alpha_id = resolve_alpha_id(comp)
    if alpha_id:
        round_vol = binance_alpha_round_volume(alpha_id, start, now_dt)
        if round_vol is not None and round_vol > 0:
            tick = binance_alpha_ticker(alpha_id)
            meta = {
                "alpha_vol24h_usd": round(tick[0], 2) if tick else None,
                "cmc_vol24h_usd": None,
                "est_buy_volume_usd": round(round_vol * 0.5, 2),
                "cutoff_source": "binance-alpha-api",
                "round_alpha_volume_usd": round(round_vol, 2),
                "alpha_price_usd": tick[1] if tick else None,
                "alpha_trades24h": tick[2] if tick else None,
                "alpha_price_change24h_pct": tick[3] if tick else None,
                "alpha_quote": tick[4] if tick else None,
            }
            kl = binance_alpha_klines(alpha_id, "1h", 24)
            if kl:
                meta["hourly_vol"] = kl[-24:]
            return round(round_vol * 0.5 / top_n, 2), meta
        # Ticker x elapsed days as the second step before CMC.
        tick = binance_alpha_ticker(alpha_id)
        if tick:
            alpha_vol = tick[0]
            est_buy = alpha_vol * elapsed * 0.5
            meta = {
                "alpha_vol24h_usd": round(alpha_vol, 2),
                "cmc_vol24h_usd": None,
                "est_buy_volume_usd": round(est_buy, 2),
                "cutoff_source": "binance-alpha-api-ticker",
                "alpha_price_usd": tick[1],
                "alpha_trades24h": tick[2],
                "alpha_price_change24h_pct": tick[3],
                "alpha_quote": tick[4],
            }
            kl = binance_alpha_klines(alpha_id, "1h", 24)
            if kl:
                meta["hourly_vol"] = kl[-24:]
            return round(est_buy / top_n, 2), meta
        print(f"Binance Alpha API empty for {alpha_id}; falling back to CMC",
              file=sys.stderr)
    slug = resolve_cmc_slug(comp)
    if slug:
        res = cmc_alpha_volume(slug)
        if res:
            alpha_vol, cmc_vol, sym = res
            if not sym or sym.upper() == comp["symbol"].upper():
                comp["cmc_slug"] = slug
                est_buy = alpha_vol * elapsed * 0.5
                return round(est_buy / top_n, 2), {
                    "alpha_vol24h_usd": round(alpha_vol, 2),
                    "cmc_vol24h_usd": round(cmc_vol, 2),
                    "est_buy_volume_usd": round(est_buy, 2),
                    "cutoff_source": "cmc-binance-alpha",
                }
            print(f"CMC slug {slug} is {sym}, not {comp['symbol']}; ignoring",
                  file=sys.stderr)
    addr = ensure_token_address(comp)
    if addr:
        chain = TOKEN_CHAINS.get(comp["symbol"], "bsc")
        g = gecko_token_stats(chain, addr)
        if g:
            vol, buys, sells = g
            total_txns = buys + sells
            buy_share = (buys / total_txns) if total_txns else 0.5
            est_buy = vol * elapsed * buy_share
            return round(est_buy / top_n, 2), {
                "alpha_vol24h_usd": None,
                "cmc_vol24h_usd": None,
                "est_buy_volume_usd": round(est_buy, 2),
                "cutoff_source": "geckoterminal-dex",
            }
        stats = dex_token_stats(addr)
        if stats:
            vol, buys, sells = stats
            total_txns = buys + sells
            buy_share = (buys / total_txns) if total_txns else 0.5
            est_buy = vol * elapsed * buy_share
            return round(est_buy / top_n, 2), {
                "alpha_vol24h_usd": None,
                "cmc_vol24h_usd": None,
                "est_buy_volume_usd": round(est_buy, 2),
                "cutoff_source": "dexscreener",
            }
    return None, None

def main():
    try:
        with open(OUT, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {"competitions": []}
    by_symbol = {c["symbol"]: c for c in data.get("competitions", [])}
    now_dt = datetime.now(timezone.utc)
    now = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    found = 0
    # New announcements are a bonus, not a blocker: if Binance's announcement
    # API is unreachable this run, cutoff tracking still happens below.
    # The outcome is recorded in competitions.json so the dashboard (and we)
    # can SEE whether auto-add is alive -- a silent failure must never look
    # like "nothing new".
    ann_status = "ok"
    try:
        announcements = list_announcements()
        # Binance publishes several announcements a day: an empty feed
        # almost never means "nothing new", it means the check is blind
        # (e.g. the CMS API 403s and the HTML fallback finds nothing).
        if not announcements:
            ann_status = "empty: no announcements returned (feed may be blocked)"
    except Exception as e:
        ann_status = f"failed: {e}"
        print(f"announcement check failed, keeping existing competitions: {e}",
              file=sys.stderr)
        announcements = []
    for a in announcements:
        title = a.get("title") or ""
        if "alpha" not in title.lower() or "trading competition" not in title.lower():
            continue
        text = detail_text(a["code"])
        comp = parse_competition(a["code"], title, text)
        if not comp:
            continue
        ex = by_symbol.get(comp["symbol"])
        if ex is None:
            by_symbol[comp["symbol"]] = comp
            found += 1
            print("NEW:", comp["symbol"], comp["periods"])
        else:
            for k in ("announcement_code", "announcement_url"):
                if not ex.get(k):
                    ex[k] = comp[k]
            if not ex.get("periods"):
                ex["periods"] = comp["periods"]
            if not ex.get("pool"):
                ex["pool"] = comp["pool"]
                ex["per_person"] = comp["per_person"]
    comps = list(by_symbol.values())
    for c in comps:
        if c.get("periods"):
            c["status"] = status_of(c, now)
    # --- Estimated cutoffs for active periods + history rollover ---
    history = data.get("history") or []
    for c in comps:
        for p in c.get("periods") or []:
            start = parse_iso(p["start"])
            end = parse_iso(p["end"])
            if start <= now_dt <= end:
                est, meta = estimate_cutoff(c, p, now_dt)
                if est is not None:
                    p["last_estimated_cutoff"] = est
                    p["cutoff_as_of"] = now
                    p["cutoff_method"] = CUTOFF_METHOD
                    if meta:
                        p["alpha_vol24h_usd"] = meta.get("alpha_vol24h_usd")
                        p["cmc_vol24h_usd"] = meta.get("cmc_vol24h_usd")
                        p["est_buy_volume_usd"] = meta.get("est_buy_volume_usd")
                        p["cutoff_source"] = meta.get("cutoff_source")
                        for _k in ("round_alpha_volume_usd", "alpha_price_usd",
                                   "alpha_trades24h", "alpha_price_change24h_pct",
                                   "alpha_quote", "hourly_vol"):
                            if meta.get(_k) is not None:
                                p[_k] = meta[_k]
                    print(f"cutoff {c['symbol']} {p['label']}: ${est:,.2f} "
                          f"(source {meta.get('cutoff_source') if meta else '?'}, "
                          f"alpha24h ${meta.get('alpha_vol24h_usd') if meta else None})")
                else:
                    print(f"cutoff {c['symbol']} {p['label']}: data unavailable, "
                          f"keeping previous", file=sys.stderr)
                time.sleep(0.3)
            elif now_dt > end and not p.get("in_history"):
                if p.get("last_estimated_cutoff") is not None:
                    history.insert(0, {
                        "symbol": c["symbol"],
                        "name": c.get("name"),
                        "period": p["label"],
                        "end": p["end"],
                        "pool": c.get("pool"),
                        "per_person": c.get("per_person"),
                        "top_n": c.get("top_n") or 2000,
                        "estimated_cutoff": p["last_estimated_cutoff"],
                        "cutoff_as_of": p.get("cutoff_as_of"),
                        "cutoff_method": p.get("cutoff_method") or CUTOFF_METHOD,
                        "source": "auto",
                    })
                    print(f"history: {c['symbol']} {p['label']} -> "
                          f"est cutoff ${p['last_estimated_cutoff']:,.2f}")
                else:
                    print(f"history: {c['symbol']} {p['label']} ended with no "
                          f"tracked estimate, skipping (page fallback covers it)")
                p["in_history"] = True
    data["history"] = history[:HISTORY_LIMIT]
    comps.sort(key=lambda c: c["periods"][0]["start"] if c.get("periods") else "9999")
    data["watcher_status"] = {
        "announcement_check": ann_status,
        "announcements_seen": len(announcements),
        "new_added": found,
        "checked_at": now,
    }
    data["updated_at"] = now
    data["source"] = "Binance official announcements (checked every 5 minutes by GitHub Actions)"
    data["competitions"] = comps
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"done: {found} new, {len(comps)} total, {len(data['history'])} history, updated {now}")


if __name__ == "__main__":
    main()
