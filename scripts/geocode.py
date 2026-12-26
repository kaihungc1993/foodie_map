"""Resolve restaurant locations to coordinates.

Uses the Places API (New) Text Search as the primary resolver, because the IG
location tag is a *business name*, not an address. The Geocoding API — which is
built for addresses — silently degrades to the city centroid when it cannot
match a business: an early run put 7 of 38 venues on the exact same point in the
middle of Taipei and reported "0 failed". Every result is now validated for
precision, and an imprecise one is a failure, not a pin.

Geocoding remains the fallback for the rare tag that is written as a real
address. Results are cached in data/geocode_cache.json (committed), so a monthly
run only looks up genuinely new venues.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import difflib
import re
import sys
from threading import Event

import requests

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))
import common

PLACES_URL = "https://places.googleapis.com/v1/places:searchText"
GEOCODE_URL = "https://maps.googleapis.com/maps/api/geocode/json"

# Bump when the resolution logic changes so --revalidate knows what is stale.
CACHE_VERSION = 3

TAIPEI = {"latitude": 25.038, "longitude": 121.547}
BIAS_RADIUS_M = 30000.0

# A result carrying only these types is an area, not a venue.
# Types that describe an area or a street rather than a venue. "route" is here
# because 「信義路四段」 — a road with no house number — passed as a precise match.
AREA_TYPES = {
    "locality", "sublocality", "political", "country", "postal_code",
    "administrative_area_level_1", "administrative_area_level_2",
    "administrative_area_level_3", "neighborhood", "route", "intersection",
}


RE_REGION = re.compile(r"^(.{1,4}?)美食$")
NON_PLACE_WORDS = {
    "人氣", "隱藏", "巷弄", "米其林", "平價", "排隊", "銅板", "深夜", "宵夜",
    "約會", "網美", "特色", "創意", "異國", "高級", "必吃", "無雷", "口袋",
}
# Countries he actually travels to. If a post reads as Taiwanese and the result
# lands in one of these, the match is wrong rather than adventurous.
FOREIGN_MARKERS = ("日本", "泰國", "美國", "韓國", "香港", "中國", "新加坡", "越南",
                   "Japan", "USA", "United States")
TAIWAN_WORDS = ("台北", "臺北", "新北", "台中", "臺中", "台南", "臺南", "高雄",
                "桃園", "新竹", "基隆", "宜蘭", "台灣", "臺灣", "嘉義", "彰化",
                "苗栗", "南投", "雲林", "屏東", "花蓮", "台東")


def expects_taiwan(post):
    tags = " ".join(post.get("hashtags") or [])
    if any(f in tags for f in FOREIGN_MARKERS):
        return False
    return any(t in tags for t in TAIWAN_WORDS)


def in_taiwan(addr):
    a = addr or ""
    return not any(f in a for f in FOREIGN_MARKERS)
TAIPEI_REGIONS = {"台北", "臺北", "新北", "北投", "士林", "內湖", "信義", "大安", "中山", "松山"}

# An IG location tag is sometimes a landmark rather than the venue: MRT stations,
# malls, districts. Those must not be used as the search text.
RE_NON_VENUE = common.RE_LANDMARK


def norm_key(s):
    return re.sub(r"[\s·•・.,、，\-_()（）｜|/]+", "", (s or "").lower())


def region_hints(post):
    """He tags posts #台北美食 / #中壢美食 / #安坑美食. That suffix is the only
    reliable signal of where a venue is — he does not only cover Taipei, and a
    Taipei-biased search silently matched a Taoyuan restaurant to a Taipei one."""
    hints = []
    for tag in post.get("hashtags") or []:
        region = {"khfineding_hsinchu": "新竹", "khfineding_hongkong": "香港",
                  "khfineding_taipei": "台北", "khfineding_macau": "澳門",
                  "khfineding_japan": "日本"}.get(tag.lower())
        if region:
            hints.append(region)
    for tag in post.get("hashtags") or []:
        m = RE_REGION.match(tag)
        # "#平價美食" is a price bracket, not a place — and it outranked 台北,
        # which is how BURGER OUT ended up geocoded to California.
        if m and m.group(1) not in NON_PLACE_WORDS:
            hints.append(m.group(1))
    # Prefer the most specific hint: 安坑 localises better than 台北.
    hints.sort(key=lambda h: h in TAIPEI_REGIONS)
    return hints


def candidates_for(post, header):
    """Ordered search strings. The caption name comes first when the location tag
    is a landmark rather than a venue."""
    tag = (post.get("locationName") or "").strip()
    name = (header.get("name") or "").strip()
    # One account writes the street address into the caption. That is the
    # author's own ground truth for which branch he ate at, so it leads the
    # search — it is far more specific than a name plus a district guess.
    address_text = ((header.get("extras") or {}).get("address_text") or "").strip()
    if address_text and name and not address_text.startswith("預約"):
        lead = [f"{name} {address_text}"]
    else:
        lead = []
    hints = region_hints(post)
    region = hints[0] if hints else None

    if tag and common.is_landmark(tag):
        bases = [name]               # landmark tag: it names a place, not the venue
    else:
        bases = [tag, name]
    bases = [b for b in dict.fromkeys(bases) if b]
    if not bases:
        return [], None

    out = list(lead)
    for b in bases:
        if region and region not in b:
            out.append(f"{b} {region}")
        out.append(b)
    return list(dict.fromkeys(out)), (region if region in TAIPEI_REGIONS or not region else None)


def is_precise(types, formatted):
    """Reject area-level matches. A venue result always carries at least one
    non-area type (restaurant, food, point_of_interest, premise, street_address)."""
    if not formatted or len(formatted) < 10:
        return False
    t = set(types or [])
    return bool(t - AREA_TYPES)


class GeocodingQuota(Exception):
    pass


class PlacesQuota(Exception):
    pass


def via_places(key, query, bias=True):
    body = {
        "textQuery": query,
        "languageCode": "zh-TW",
        "regionCode": "TW",
        "maxResultCount": 1,
    }
    # Only bias toward Taipei when the post itself points there; biasing a
    # Taoyuan venue into Taipei is how 樂魚料亭 matched the wrong restaurant.
    if bias:
        body["locationBias"] = {"circle": {"center": TAIPEI, "radius": BIAS_RADIUS_M}}
    r = requests.post(PLACES_URL, json=body, headers={
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": (
            "places.id,places.displayName,places.formattedAddress,"
            "places.location,places.types"
        ),
    }, timeout=30)

    if r.status_code == 403:
        raise SystemExit(
            "Places API returned 403. Enable 'Places API (New)' in the Cloud project "
            "and add it to the server key's API restrictions. See SETUP.md."
        )
    if r.status_code == 429:
        raise PlacesQuota()
    r.raise_for_status()

    places = r.json().get("places") or []
    if not places:
        return None
    p = places[0]
    loc = p.get("location") or {}
    formatted = p.get("formattedAddress")
    if not is_precise(p.get("types"), formatted):
        return None
    return {
        "status": "OK",
        "source": "places",
        "formatted_address": formatted,
        "matched_name": (p.get("displayName") or {}).get("text"),
        "lat": loc.get("latitude"),
        "lng": loc.get("longitude"),
        "place_id": p.get("id"),
    }


def via_geocoding(key, query, *, venue_only=False):
    r = requests.get(GEOCODE_URL, params={
        "address": query, "language": "zh-TW", "region": "tw", "key": key,
    }, timeout=30)
    r.raise_for_status()
    d = r.json()
    if d.get("status") == "OVER_QUERY_LIMIT":
        raise GeocodingQuota()
    if d.get("status") != "OK" or not d.get("results"):
        return None
    top = d["results"][0]
    if venue_only:
        if top.get("partial_match") or not set(top.get("types", [])) & {
                "restaurant", "bakery", "cafe", "bar", "food", "meal_takeaway", "meal_delivery"}:
            return None
    elif top.get("partial_match"):
        return None
    formatted = top.get("formatted_address")
    if not is_precise(top.get("types"), formatted):
        return None  # the city-centroid case
    loc = top["geometry"]["location"]
    return {
        "status": "OK",
        "source": "geocoding",
        "formatted_address": formatted,
        "lat": loc["lat"],
        "lng": loc["lng"],
        "place_id": top.get("place_id"),
    }


def similarity(a, b):
    return difflib.SequenceMatcher(None, (a or "").lower(), (b or "").lower()).ratio()


def score(matched, tag, name):
    """How well the matched venue name corresponds to what the post called it.
    Official listings are verbose (「翔鮨 Sushi Omakase 中山區無菜單日本料理」),
    so substring containment counts as a full match."""
    m = (matched or "").lower()
    if not m:
        return 0.0
    best = 0.0
    for want in (tag, name):
        w = (want or "").strip().lower()
        if not w:
            continue
        if w in m or m in w:
            return 1.0
        best = max(best, similarity(w, m))
    return best


ACCEPT = 0.55   # good enough to stop searching
REVIEW = 0.34   # below this, keep the pin but flag it for a human


def resolve(key, post, header):
    cands, bias_region = candidates_for(post, header)
    tag, name = post.get("locationName"), header.get("name")
    # Scoring against a landmark tag is self-fulfilling: 「信義安和」 matches
    # 「信義安和站」 perfectly and beats the real restaurant name.
    if common.is_landmark(tag):
        tag = None
    bias = bias_region is not None

    want_tw = expects_taiwan(post)

    # The author's own street address outranks name similarity. Scoring by name
    # was letting a same-name venue in the wrong city beat the right one: the
    # 蜷尾家 collab in 松山 resolved to the original shop in Tainan, because the
    # address result's official name did not look like what he called it.
    address_text = ((header.get("extras") or {}).get("address_text") or "").strip()
    if address_text and not address_text.startswith("預約"):
        res = via_places(key, f"{header.get('name') or ''} {address_text}".strip(),
                         bias=bias)
        if res and (not want_tw or in_taiwan(res.get("formatted_address"))):
            res["score"] = 1.0
            res["source"] = "places-address"
            res["query"] = address_text
            res["low_confidence"] = False
            return res

    best = None
    for q in cands:
        res = via_places(key, q, bias=bias)
        if res is None:
            continue
        if want_tw and not in_taiwan(res.get("formatted_address")):
            continue          # a Taipei post did not mean a burger joint in California
        res["score"] = score(res.get("matched_name"), tag, name)
        res["query"] = q
        if best is None or res["score"] > best["score"]:
            best = res
        if res["score"] >= ACCEPT:
            break

    if best is None:
        for q in cands:
            g = via_geocoding(key, q)
            if g:
                g["score"] = 0.0
                g["query"] = q
                best = g
                break

    if best is None:
        return {"status": "NO_PRECISE_MATCH", "source": None, "score": 0.0,
                "query": cands[0] if cands else None}
    best["low_confidence"] = best["score"] < REVIEW
    return best


def provisional_location(key, post, header):
    """Use precise geocodes while Places Text Search is unavailable."""
    address = (header.get("extras") or {}).get("address_text")
    candidates, _ = candidates_for(post, header)
    for query in list(dict.fromkeys(candidates))[:2]:
        result = via_geocoding(key, query, venue_only=True)
        if result and (not expects_taiwan(post) or in_taiwan(result["formatted_address"])):
            return dict(result, source="pending-places", query=query)
    if address and re.search(r"[路街段巷].*號", address):
        result = via_geocoding(key, address)
        if result and in_taiwan(result["formatted_address"]):
            # A street address can represent many tenants. It has no venue ID.
            return dict(result, source="pending-places", place_id=None, query=address)
    return {"source": "pending-places", "status": "NO_PRECISE_MATCH"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geocoding-only", action="store_true",
                    help="skip Places Text Search when its daily quota is exhausted")
    ap.add_argument("--retry-failed", action="store_true",
                    help="re-attempt venues that previously found no precise match")
    ap.add_argument("--revalidate", action="store_true",
                    help="re-resolve entries cached by an older version of this script")
    args = ap.parse_args()

    key = common.require_env("GOOGLE_GEOCODING_KEY")
    posts = common.read_json(common.RAW_POSTS, {})
    extracted = common.read_json(common.EXTRACTED, {})
    cache = common.read_json(common.GEOCACHE, {})

    # One lookup per distinct venue, not per post — repeat visits share a key.
    wanted = {}
    for pid, post in posts.items():
        ex = extracted.get(pid)
        if not ex:
            continue

        # Roundup posts name several venues and carry no per-venue location tag,
        # so each is resolved from its name plus the post's region hashtags. They
        # are handled regardless of is_restaurant: the classifier judges the post
        # as a whole, and "five best burger joints" is not a single review.
        if (ex.get("pin_count") or 0) > 1:
            for v in ex.get("venues") or []:
                if not v.get("name"):
                    continue
                # A region written on the venue line beats the post's hashtags.
                tags = list(post.get("hashtags") or [])
                if v.get("region"):
                    tags.insert(0, f"{v['region']}美食")
                wanted.setdefault("rv:" + norm_key(v["name"]),
                                  ({"locationName": None, "hashtags": tags},
                                   {"name": v["name"]}))
            continue

        if not ex["llm"]["is_restaurant"]:
            continue
        if common.is_area_only(post, ex):
            continue
        k = common.geo_key(post, ex)
        if not k:
            continue
        # Two reviewers can share a venue key. Prefer the post that carries a
        # street address: setdefault kept whichever was iterated first, so the
        # one author who writes addresses was being ignored half the time.
        has_addr = bool((ex.get("extras") or {}).get("address_text"))
        cur = wanted.get(k)
        if cur is None or (has_addr and not (cur[1].get("extras") or {}).get("address_text")):
            wanted[k] = (post, ex)

    def stale(k):
        if k not in cache:
            return True
        e = cache[k]
        if e.get("source") in {"manual-preview", "pending-places"}:
            return not args.geocoding_only
        if args.revalidate and e.get("version") != CACHE_VERSION:
            return True
        if args.retry_failed and e.get("status") != "OK":
            return True
        return False

    todo = [(k, v) for k, v in wanted.items() if stale(k)]
    print(f"{len(wanted)} distinct venues, {len(todo)} to resolve")

    ok = fail = flagged = 0
    geocoding_unavailable = Event()
    places_unavailable = Event()
    if args.geocoding_only:
        places_unavailable.set()

    def lookup(item):
        k, (post, ex) = item
        try:
            if not places_unavailable.is_set():
                try:
                    return k, resolve(key, post, ex)
                except PlacesQuota:
                    places_unavailable.set()
                    print("Places Text Search limit reached. Using provisional geocodes.")
            if k in cache or geocoding_unavailable.is_set():
                return k, None
            return k, provisional_location(key, post, ex)
        except GeocodingQuota:
            geocoding_unavailable.set()
            return k, None
        except requests.RequestException as error:
            print(f"Deferred {k}: {type(error).__name__}", file=sys.stderr)
            return k, None

    with ThreadPoolExecutor(max_workers=6) as pool:
        for i, (k, res) in enumerate(pool.map(lookup, todo), 1):
            if res is None:
                fail += 1
                continue
            res["version"] = CACHE_VERSION
            if res["status"] == "OK":
                ok += 1
                flagged += int(bool(res.get("low_confidence")))
            else:
                fail += 1
            if cache.get(k, {}).get("source") == "pending-places" and cache[k].get("status") == "OK" and res["status"] != "OK":
                continue
            if cache.get(k, {}).get("source") != "manual-preview" or (
                    res["status"] == "OK" and not res.get("low_confidence") and
                    abs(res["lat"] - cache[k]["lat"]) < .002 and
                    abs(res["lng"] - cache[k]["lng"]) < .002):
                cache[k] = res
            if i % 25 == 0:
                print(f"  {i}/{len(todo)}")
                common.write_json(common.GEOCACHE, cache)

    common.write_json(common.GEOCACHE, cache)
    if geocoding_unavailable.is_set():
        print("::warning::Geocoding quota reached. Unresolved venues will be retried.")
    unresolved = [k for k in wanted if cache.get(k, {}).get("status") != "OK"]
    print(f"resolved {ok}, failed {fail}; cache holds {len(cache)}")
    if flagged:
        print(f"  {flagged} low-confidence matches — verify these before trusting the pin")
    if unresolved:
        print(f"  {len(unresolved)} venues without coordinates "
              f"(listed in the site but not pinned)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
