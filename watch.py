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

It also tracks an ESTIMATED leaderboard cutoff for every active period,
computed from public on-chain market data (DexScreener 24h DEX volume),
using exactly the same formula as the public tracker page:

    elapsed_days   = max(0.05, (now - period start) / 86400)
    buy_share      = buys24h / (buys24h + sells24h)   (0.5 if no trades)
    est_buy_volume = dex_vol24h_usd * elapsed_days * buy_share
    est_cutoff     = est_buy_volume / top_n

This is an UPPER-BOUND ESTIMATE, not Binance's real cutoff: the real final
cutoff exists only inside the logged-in Binance app and is never published
anywhere. When a period ends, its last estimated cutoff (the final one
computed while the period was still active) is moved into the "history"
array (newest first, capped at 10). Periods that ended before cutoff
tracking existed get no auto history entry -- those rounds were verified by
hand and backfilled into the history array instead.

If market data is unavailable for a token, its cutoff is left null so the
page shows "পাওয়া যায়নি" instead of a made-up number. Nothing here
scrapes Binance Square or logs in to Binance. What the watcher never does:
no Binance login, no password/OTP, no scraping of Binance Square, no
invented numbers -- missing data stays null so the page shows
"পাওয়া যায়নি".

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
CUTOFF_METHOD = ("DexScreener 24h DEX volume x elapsed days x buy share / top_n; "
                 "estimate from public on-chain data, NOT the official Binance cutoff")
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

def estimate_cutoff(comp, period, now_dt):
    """Estimated cutoff in USD for one active period, or None if data is missing.

    Same formula as the tracker page: DexScreener 24h DEX volume x elapsed
    days in the period x buy-transaction share, divided by the winner count.
    """
    addr = ensure_token_address(comp)
    if not addr:
        return None
    stats = dex_token_stats(addr)
    if stats is None:
        return None
    vol, buys, sells = stats
    start = parse_iso(period["start"])
    elapsed = max(0.05, (now_dt - start).total_seconds() / 86400.0)
    total_txns = buys + sells
    buy_share = (buys / total_txns) if total_txns else 0.5
    top_n = comp.get("top_n") or 2000
    return round(vol * elapsed * buy_share / top_n, 2)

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
    try:
        announcements = list_announcements()
    except Exception as e:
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
                est = estimate_cutoff(c, p, now_dt)
                if est is not None:
                    p["last_estimated_cutoff"] = est
                    p["cutoff_as_of"] = now
                    p["cutoff_method"] = CUTOFF_METHOD
                    print(f"cutoff {c['symbol']} {p['label']}: ${est:,.2f}")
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
    data["updated_at"] = now
    data["source"] = "Binance official announcements (checked every 5 minutes by GitHub Actions)"
    data["competitions"] = comps
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"done: {found} new, {len(comps)} total, {len(data['history'])} history, updated {now}")


if __name__ == "__main__":
    main()
