#!/usr/bin/env python3
"""Binance Alpha trading competition watcher.

Runs hourly on GitHub Actions. Checks Binance's official announcements for
new Alpha trading competitions, parses periods / prize pool / per-person
reward from the announcement text, and updates competitions.json.

The public tracker page reads competitions.json, so a newly announced
competition appears on the tracker without anyone touching it by hand.

Only the standard library is used, so no dependencies need installing.
"""
import json
import re
import sys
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


def main():
    try:
        with open(OUT, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {"competitions": []}
    by_symbol = {c["symbol"]: c for c in data.get("competitions", [])}
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    found = 0
    for a in list_announcements():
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
    comps.sort(key=lambda c: c["periods"][0]["start"] if c.get("periods") else "9999")
    data["updated_at"] = now
    data["source"] = "Binance official announcements (checked hourly by GitHub Actions)"
    data["competitions"] = comps
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"done: {found} new, {len(comps)} total, updated {now}")


if __name__ == "__main__":
    main()
