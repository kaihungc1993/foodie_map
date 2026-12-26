"""Fetch posts from Instagram via the Apify Instagram Scraper.

Incremental by default: pulls the newest `--limit` posts and merges them into
data/raw_posts.json, keyed by post id. Use --backfill for up to 1,000 posts per account.
"""
import argparse
import collections
from datetime import datetime
from decimal import Decimal
from pathlib import Path
import re
import sys
from urllib.parse import urlparse
import time

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common

ACTOR = "apify~instagram-scraper"
ENDPOINT = f"https://api.apify.com/v2/acts/{ACTOR}/run-sync-get-dataset-items"

# Fields we keep. The actor returns a lot more (image CDN urls that expire,
# comment threads); storing only these keeps raw_posts.json reviewable in a diff.
# `displayUrl` is deliberately absent: Instagram hands back a signed CDN URL whose
# host and tokens rotate on every fetch, so keeping it rewrote 40 lines of
# raw_posts.json on every run and produced a "refresh" commit with no real change.
# It also expires, so it was never usable on the site.
KEEP = [
    "id", "shortCode", "url", "caption", "timestamp", "type",
    "locationName", "locationId", "hashtags", "likesCount", "commentsCount",
    "ownerUsername",
]


# Free-tier ceiling observed for this actor. Keep a server-side charge cap
# even if pricing changes. Recheck rates before raising it.
RESULT_USD = Decimal("0.0027")


def check_budget(token, requested):
    """Reserve for ALL returned items, including duplicates and collaborators."""
    response = requests.get("https://api.apify.com/v2/users/me/limits",
                            headers={"Authorization": f"Bearer {token}"}, timeout=20)
    response.raise_for_status()
    info = response.json()["data"]
    remaining = (Decimal(str(info["limits"]["maxMonthlyUsageUsd"])) -
                 Decimal(str(info["current"]["monthlyUsageUsd"])))
    required = RESULT_USD * requested
    if remaining < required:
        raise SystemExit(f"Apify: available ${max(Decimal(0), remaining):.4f}, "
                         f"requested run caps total ${required:.4f}. No actors started.")


def fetch(token, account, limit):
    """One actor run per account.

    Deliberately not one run with several directUrls: `resultsLimit` is a total
    for the run, so a combined call would spend the whole budget on whichever
    account the actor walked first and starve the rest.
    """
    payload = {
        "directUrls": [f"https://www.instagram.com/{account}/"],
        "resultsType": "posts",
        "resultsLimit": limit,
        "addParentData": False,
    }
    for attempt in range(3):
        try:
            r = requests.post(ENDPOINT, headers={"Authorization": f"Bearer {token}"},
                              params={"maxTotalChargeUsd": str(RESULT_USD * limit)},
                              json=payload, timeout=900)
        except requests.ConnectTimeout:
            if attempt == 2:
                raise
            time.sleep(30 * (attempt + 1))
            continue
        if r.status_code < 400:
            return r.json()
        # A lost response or 5xx can follow a successful, billable actor start.
        # Only replay when the request did not connect or was rate limited.
        if r.status_code == 429 and attempt < 2:
            wait = 30 * (attempt + 1)
            print(f"apify {r.status_code}, retrying in {wait}s", file=sys.stderr)
            time.sleep(wait)
            continue
        raise SystemExit(f"Apify failed {r.status_code}: {r.text[:400]}")
    raise SystemExit("Apify failed after retries")


def ingest(existing, items, targets, *, offline=False):
    """Validate a batch before persisting and count each canonical post once."""
    if not isinstance(items, list) or not items:
        raise ValueError("Expected a non-empty list of Instagram posts")
    by_code = {p["shortCode"]: key for key, p in existing.items() if p.get("shortCode")}
    accepted = collections.Counter()
    for item in items:
        if not isinstance(item, dict) or item.get("error"):
            raise ValueError("Invalid actor response or import record")
        owner = item.get("ownerUsername")
        if not owner:
            raise ValueError("Post missing ownerUsername")
        if owner not in targets:
            # Collaborator posts may appear in a feed belonging to another author.
            # Only the author's own feed contributes the review.
            continue
        url = urlparse(item.get("url") or "")
        match = re.fullmatch(r"/(?:[\w.]+/)?(?:p|reel|tv)/([\w-]+)/?", url.path)
        if url.scheme != "https" or url.hostname not in ("instagram.com", "www.instagram.com") or not match:
            raise ValueError(f"Invalid post URL for @{owner}")
        code = match[1]
        if item.get("shortCode") and item["shortCode"] != code:
            raise ValueError(f"Shortcode disagrees with URL for @{owner}")
        pid = str(item.get("id") or code)
        key = by_code.get(code, pid)
        old = existing.get(key, {})
        if old and old.get("shortCode") not in (None, code):
            raise ValueError(f"Post ID collision for {code}")
        timestamp = item.get("timestamp")
        if not timestamp or datetime.fromisoformat(timestamp.replace("Z", "+00:00")).tzinfo is None:
            raise ValueError(f"Expected timezone-aware timestamp for {code}")
        if "caption" not in item or not isinstance(item["caption"], (str, type(None))):
            raise ValueError(f"Missing caption for {code}")
        post = {k: item.get(k, old.get(k)) for k in KEEP}
        post.update(id=key, shortCode=code, caption=item["caption"] or "")
        if old.get("currency") and old.get("caption") == post["caption"]:
            post["currency"] = old["currency"]
        if offline:
            if item.get("currency"):
                if not re.fullmatch("[A-Z]{3}", item["currency"]):
                    raise ValueError(f"Expected ISO currency code for {code}")
                post["currency"] = item["currency"]
            if item.get("categories"):
                if not isinstance(item["categories"], list) or not all(
                    isinstance(c, str) for c in item["categories"]
                ):
                    raise ValueError(f"Expected a category list for {code}")
                post["categories"] = item["categories"]
        existing[key] = post
        by_code[code] = key
        accepted[owner] += 1
    if not accepted:
        raise ValueError("No posts attributable to the selected accounts")
    return accepted


def save_posts(posts):
    path = common.RAW_POSTS
    staging = path.with_suffix(".json.tmp")
    common.write_json(staging, posts)
    staging.replace(path)


def main():
    ap = argparse.ArgumentParser()
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--limit", type=int, help="recent posts per account (default 40)")
    mode.add_argument("--backfill", action="store_true", help="request up to 1000 posts per account")
    mode.add_argument("--import-json", type=Path, help="import a local JSON array without Apify")
    ap.add_argument("--account", action="append", choices=common.account_names(),
                    help="select an account (repeatable; default all)")
    args = ap.parse_args()
    if args.limit is not None and args.limit <= 0:
        ap.error("--limit must be positive")
    targets = list(dict.fromkeys(args.account or common.account_names()))
    posts = common.read_json(common.RAW_POSTS, {})
    if args.import_json:
        items = common.read_json(args.import_json, None)
        if isinstance(items, dict):
            items = list(items.values())
        counts = ingest(posts, items, targets, offline=True)
        save_posts(posts)
        print(f"Imported {dict(counts)}; {len(posts)} unique posts in cache")
        return 0

    token = common.require_env("APIFY_TOKEN")
    limit = 1000 if args.backfill else args.limit or 40
    check_budget(token, limit * len(targets))
    for account in targets:
        before = len(posts)
        known_codes = {p["shortCode"] for p in posts.values()
                       if p.get("ownerUsername") == account and p.get("shortCode")}
        items = fetch(token, account, limit)
        counts = ingest(posts, items, [account])
        if len(items) >= limit and known_codes and not args.backfill:
            if not any(p.get("shortCode") in known_codes for p in items):
                raise RuntimeError(f"@{account} has no overlap with cache; retry with a larger --limit")
        save_posts(posts)
        print(f"@{account}: {len(items)} returned, {counts[account]} attributable posts, "
              f"{len(posts)-before} new")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
