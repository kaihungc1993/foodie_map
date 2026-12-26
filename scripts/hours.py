"""Fetch opening hours and business status from Google Places.

Places Details calls are billable. Bound each run, share the budget between
new places and the oldest due checks, and retain prior observations on errors.

The raw weekly schedule is reduced to what is actually asked of it: does this
place serve lunch, does it serve dinner, and which days is it shut.
"""
import argparse
from datetime import datetime, timedelta, timezone
from itertools import zip_longest
import sys
import time

import requests

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))
import common

DETAILS_URL = "https://places.googleapis.com/v1/places/{}"
FIELDS = "id,businessStatus,regularOpeningHours"
DEFAULT_LIMIT = 160
INTERVAL_DAYS = {"CLOSED_TEMPORARILY": 30, "CLOSED_PERMANENTLY": 365}
UNKNOWN_TIME = datetime.min.replace(tzinfo=timezone.utc)

LUNCH_MIN = 12 * 60          # noon
DINNER_MIN = 19 * 60         # 7pm


def fetch(key, place_id):
    r = requests.get(DETAILS_URL.format(place_id),
                     params={"fields": FIELDS, "languageCode": "zh-TW",
                             "regionCode": "TW"},
                     headers={"X-Goog-Api-Key": key,
                              "X-Goog-FieldMask": FIELDS},
                     timeout=30)
    if r.status_code == 403:
        raise SystemExit(
            "Places returned 403. The server key needs 'Places API (New)' enabled. "
            "See SETUP.md."
        )
    if r.status_code == 429:
        raise SystemExit("Places Enterprise quota exhausted; cached results are saved.")
    if r.status_code == 404:
        return {"status": "NOT_FOUND"}
    r.raise_for_status()
    d = r.json()
    return {
        "status": "OK",
        "business_status": d.get("businessStatus"),
        "periods": (d.get("regularOpeningHours") or {}).get("periods"),
        "weekday_text": (d.get("regularOpeningHours") or {}).get("weekdayDescriptions"),
    }


def covers(period, day, minute):
    """Does this opening period cover `minute` on weekday `day` (0=Sunday)?"""
    o, c = period.get("open"), period.get("close")
    if not o:
        return False
    if not c:                                   # open-ended entry means 24 hours
        return o.get("day") == day
    start = o["day"] * 1440 + o.get("hour", 0) * 60 + o.get("minute", 0)
    end = c["day"] * 1440 + c.get("hour", 0) * 60 + c.get("minute", 0)
    if end <= start:                            # wraps past midnight into next week
        end += 7 * 1440
    t = day * 1440 + minute
    return start <= t < end or start <= t + 7 * 1440 < end


def summarise(entry):
    """Reduce a week of periods to lunch / dinner / closed-day counts."""
    periods = entry.get("periods")
    if entry.get("status") != "OK" or not periods:
        return {"serves_lunch": None, "serves_dinner": None,
                "lunch_days": None, "dinner_days": None, "closed_days": None}

    lunch = sum(1 for d in range(7) if any(covers(p, d, LUNCH_MIN) for p in periods))
    dinner = sum(1 for d in range(7) if any(covers(p, d, DINNER_MIN) for p in periods))
    openday = sum(1 for d in range(7)
                  if any(covers(p, d, LUNCH_MIN) or covers(p, d, DINNER_MIN)
                         for p in periods))
    return {
        "serves_lunch": lunch > 0,
        "serves_dinner": dinner > 0,
        "lunch_days": lunch,
        "dinner_days": dinner,
        "closed_days": 7 - openday,
    }


def timestamp(entry, field):
    try:
        value = datetime.fromisoformat(entry.get(field) or "")
    except (ValueError, TypeError):
        return UNKNOWN_TIME
    return value if value.tzinfo else UNKNOWN_TIME


def select_places(place_ids, cache, now, limit, refresh=False):
    """Interleave first checks with due checks. Legacy entries have no check date."""
    new, existing = [], []
    for pid in sorted(set(place_ids)):
        if pid not in cache:
            new.append(pid)
            continue
        entry = cache[pid]
        checked = timestamp(entry, "checked_at")
        days = INTERVAL_DAYS.get(entry.get("business_status"), 90)
        if refresh or now - checked >= timedelta(days=days):
            # Failed checks move to the tail without resetting their success date.
            existing.append((max(checked, timestamp(entry, "last_attempt_at")), pid))
    due = [pid for _, pid in sorted(existing)]
    return [pid for pair in zip_longest(new, due) for pid in pair if pid][:limit]


def update_places(key, todo, cache, now):
    """Retain the last known status, including for 404s (not proof of closure)."""
    failed = 0
    for pid in todo:
        try:
            result = fetch(key, pid)
        except requests.RequestException as error:
            print(f"{pid}: {type(error).__name__}", file=sys.stderr)
            result = {}
        if result.get("status") != "OK" or not result.get("business_status"):
            failed += 1
            prior = cache.setdefault(pid, {"status": "UNKNOWN"})
            prior["last_attempt_at"] = now.isoformat()
        else:
            cache[pid] = {**result, "checked_at": now.isoformat()}
        time.sleep(0.04)
    return failed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true", help="ignore age but still respect --limit")
    ap.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="maximum calls this run")
    args = ap.parse_args()
    if not 1 <= args.limit <= 900:
        ap.error("--limit must be between 1 and 900")

    geo = common.read_json(common.GEOCACHE, {})
    cache = common.read_json(common.HOURS, {})
    place_ids = {v["place_id"] for v in geo.values()
                 if v.get("status") == "OK" and v.get("place_id")}
    now = datetime.now(timezone.utc)
    todo = select_places(place_ids, cache, now, args.limit, args.refresh)
    print(f"{len(place_ids)} places, {len(todo)} to check")
    if not todo:
        return 0
    key = common.require_env("GOOGLE_GEOCODING_KEY")
    try:
        failed = update_places(key, todo, cache, now)
    finally:
        staging = common.HOURS.with_suffix(".json.tmp")
        common.write_json(staging, cache)
        staging.replace(common.HOURS)
    if failed:
        print(f"::warning::{failed} Places checks failed. Prior observations retained.")
    print(f"Checked {len(todo) - failed} places, cache holds {len(cache)}")
    closed = [p for p, v in cache.items() if v.get("business_status") == "CLOSED_PERMANENTLY"]
    if closed:
        print(f"  {len(closed)} marked CLOSED_PERMANENTLY by Google")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
