# Foodie Map

A static map of restaurant reviews from the Instagram accounts listed in
`config/accounts.json`. Choose one account for raw scores or several for a
combined percentile rank (PR). Localhost keeps note edits in browser storage.

## Local preview

With dependencies installed and the cached data present, run these commands
without crawling, publishing or invoking paid classification APIs.

```sh
.venv/bin/python -m unittest discover -s tests
.venv/bin/python scripts/build.py
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs
```

Open http://localhost:8000/. To add a local sample, run
`scripts/crawl.py --import-json PATH` with an array of Instagram post records
and then `scripts/extract.py --offline` before building. Imported categories
and currency hints must be checked against the caption. Preview classifications
are replaced on the next online extraction, and manual-preview coordinates
are queued for Places verification. Archived closures without a Google place ID
stay hidden by default and require manual review, particularly after an address
changes tenants.

Account setup and API keys: **[SETUP.md](SETUP.md)**.

## Pipeline

    crawl.py → extract.py → geocode.py → hours.py → build.py → docs/
    (Apify)    (parsers +     (Places)      (Places)   (aggregate) (Pages)
                LLM)

| Step | Input | Output | Notes |
|---|---|---|---|
| `crawl.py` | Instagram via Apify | `data/raw_posts.json` | Incremental; `--backfill` for up to 1,000 per account |
| `extract.py` | raw posts | `data/extracted.json` | Per-account parser + OpenAI classification (Anthropic optional), cached per post |
| `geocode.py` | IG location tags | `data/geocode_cache.json` | One lookup per venue, cached by location |
| `hours.py` | place ids | `data/hours_cache.json` | Lunch / dinner / closed days, Enterprise SKU |
| `build.py` | all of the above | `docs/data/restaurants.json` | Groups posts into restaurants |

The weekly job checks up to 160 Places IDs, interleaving new venues and
rechecks. Operating venues are due after 90 days, temporary closures after 30,
permanent closures after 365. A failed request preserves the previous status.

### Accounts and parsers

`config/accounts.json` lists the crawled accounts and marks one `primary`. Each
account must have a registered parser. Seven accounts share the dining parser
with account-specific name and score patterns.

The primary account is load-bearing beyond display order: the shown venue name and
the surviving id in a merge are both anchored to it, so a second reviewer's newer
post cannot rename or re-key a restaurant that already exists.

### Rating scales

Each reviewer contributes their latest explicit score per venue. The frozen
histograms in `config/rating_calibration.json` define PR as 100 times the count
below plus half the count tied, divided by the total. The map averages the PRs
of the selected reviewers with calibrated scores. After checking historical
coverage, review the histogram from `scripts/calibrate.py --report` and copy
it into that account's configuration. Never freeze a three-post sample.
A reviewer without a histogram still shows raw scores. Explicit recommendations
and PR of at least 75 count once per author across all sources, with explicit
negative verdicts overriding the high-score rule. Text verdicts never change PR.

born2eat's hand-set thresholds (4.3 願意再訪, 4.6 愛店) turn out to sit almost exactly
on quintiles of his own ratings — top 77.7 / 58.3 / 38.0 / 22.3% — which is why the
same percentile framing carries to another reviewer without changing his map at all.

jc gets **four** tiers rather than five: 45.9% of his restaurants sit on the single
value 3.75, and no cut point can split one value.

### Why the split in `extract.py`

His captions open with a rigid header:

    📍GiraPizza 旋轉披薩
    💰人均400-600元
    2訪/4.6⭐️（滿分5⭐️)
    目前心中台北最愛的義式披薩，快去訂位！

Name, price, visit count and rating are parsed by regex — deterministic and free.
OpenAI (`gpt-4.1-mini`) handles only what needs judgement: whether the post is a
restaurant review at all, and which categories from `config/categories.json` apply.
It uses the Responses API with a strict JSON schema for both posts and roundup
venues. Existing classifications stay cached when switching providers.

`extract.py` defaults to `--provider openai`; select `--provider anthropic` to use
Claude (`claude-opus-5`) instead. Set `LLM_PROVIDER` in `.env.local` or pass the
flag explicitly. Override models with `--model`, `OPENAI_MODEL`, or
`ANTHROPIC_MODEL`. Anthropic runs of more than 20 posts use its Batch API unless
`--sync` is set; OpenAI runs use synchronous requests.

### Roundup posts

About 2% of posts are roundups listing several restaurants (「五家台北滷肉飯私心推薦」).
Each is split per venue rather than attributed to its first 📍. Venues are
classified individually — inheriting the post's categories would tag every venue
in a Fukuoka roundup as 壽司 + 拉麵 + 燒肉 at once.

Two rating notations appear in them. Fukuoka posts score each venue
「推薦指數：4.75⭐️」 in quarter-star steps on the usual 0-5 scale. The Tainan post
grades Michelin-style with the rubric printed in the caption, so it is stored as
`guide_stars` and displayed separately from numerical scores.

### Grouping

Restaurants are keyed on the **Instagram location id**, which is stable across
posts. Name matching alone would split venues — post `DcN40K1DwpE` writes
「德榮軒脆皮鰻魚飯專賣店」 in the caption while its location tag reads
「德榮軒 初•一脆皮鰻魚飯專門店」.

Rating and visit count come from the newest post in each group; categories are the
union across all its posts. Venues closer than 50m are written to
`data/merges.json` as suggestions for review — never merged automatically, since
department store food halls legitimately share coordinates.

Two entries sharing a Places id are merged automatically — one business, one id,
however differently he spelled the name. Verified against the whole dataset before
switching this on: all 54 shared ids were genuine duplicates, and distinct
restaurants at one address hold different ids.

An IG location tag is sometimes a landmark rather than the venue — 「信義安和站」
is an MRT station two different restaurants were tagged with, and grouping on it
merged them into one entry. Landmark tags no longer drive grouping or geocoding.

Restaurant ids are permanent — `docs/data/notes.json` and `?r=` deep links are keyed
on them. Every id ever published is kept in `data/id_ledger.json`, and one that
retires (a roundup-only venue gaining its own review post) is redirected through
`id_aliases` in `restaurants.json`. `scripts/migrate_notes.py` applies those moves to
existing notes.

One account writes the street address into its captions. That address leads the
geocoding search — the author was physically there — and afterwards the two sources
are compared: house-number disagreements land in `data/source_conflicts.json` for
review. That check is how a 蜷尾家 collab in 松山 was caught resolving to the original
shop in Tainan.

To force a merge, add a cluster to `merges.json` (first id wins):

```json
{ "merge": [["loc:111", "loc:222"]], "split": ["loc:333"] }
```

## Personal notes

Notes are edited in the page and committed to `docs/data/notes.json` through the
GitHub Contents API, using a fine-grained PAT you paste once (stored in that
browser's `localStorage`, never sent anywhere else). Unsaved edits are kept as
local drafts. Saving re-reads the remote file first, so a note saved on your phone
is not clobbered by one saved on your laptop.

**This repo is public, so notes are publicly readable.** Keep them to
「點鴨胸」-grade content.

## Online refresh with API credentials

```bash
python3 -m venv .venv && ./.venv/bin/pip install -r requirements.txt
./.venv/bin/python scripts/crawl.py --limit 40
./.venv/bin/python scripts/extract.py
./.venv/bin/python scripts/geocode.py
./.venv/bin/python scripts/hours.py --limit 160
./.venv/bin/python scripts/build.py
cd docs && python3 -m http.server 8000     # http://localhost:8000
```

`http://localhost:8000/*` must be in the browser key's referrer allowlist or the
map will not load.

## Refresh job

The crawler checks the available Apify monthly budget before starting actors.
It reserves the requested number of results per account at the configured
unit price and passes a charge limit for each run. Collaborator posts and
duplicates still consume budget. Use a single account and a smaller limit when
the backfill ceiling would exceed the remaining balance. Geocoding falls back
to provisional results when Places Text Search reaches its daily limit. The
next online geocode run retries provisional records and missing locations.


`.github/workflows/refresh.yml` is configured for Mondays at 10:00 Taipei once deployed.
Manual runs accept `account`, `limit`, `backfill`, and
`force_extract` (re-classify everything after editing the category list).

The optional `provider` input defaults to `openai`, including scheduled runs.
Credentials and model access are checked before crawling. Classification failures
stop the refresh instead of publishing incomplete results.

The job commits directly to `main`; Pages serves `/docs` from that branch.
Pushes retry with rebase because the browser writes notes to the same branch.

## Dessert mode

Preview at [localhost](http://localhost:8000/?mode=dessert). The static,
curated snapshot in `docs/data/sweets.json` is independent of the weekly
Instagram refresh. The map uses the latest edition by default. Gray pins
include past winners and IG-only dessert venues. Their switches default to
on and can be disabled independently. Selecting a numeric tier initially
hides gray pins, which can be added back explicitly. In cumulative mode,
prior winners count as scored venues. The date preset uses OR for included
tags and excludes any matching negative tag. The editable 正餐為主 exclusion
uses mealFirst annotations in sweets.json and IG category signals. Item filters use keywords across both
editions, so they do not guarantee a dessert is still on the menu.

The sources are the [2025 edition](https://500times.udn.com/wtimes/story/124537/8931871)
and [2026 edition](https://500times.udn.com/wtimes/story/124537/9696471),
their linked judge articles and the official
[2025 map](https://www.google.com/maps/d/viewer?mid=1v9Zv2yJF3JRzsOZ4yx9yPv6SqbQtrMM)
and [2026 map](https://www.google.com/maps/d/viewer?mid=1_mkY4nu0pD41456aD3EoJC9yOgAdMHo).
Each judge entry is one vote. Group by venue, year and item. Use the stable
venue ID for new editions, keep aliases, and set igId only on a reviewed
branch match. Coordinates are reference locations, not evidence of current
opening status. Keep non-geographic records searchable without a pin.

To add an edition, reconcile the ten selections from each of 50 judges with
the publisher's map by shop, city and item. Verify individual shop totals
before adding the year to editions and extending tests/test_sweets.py.
The initial snapshot has 357 and 387 distinct annual entries after name and
branch reconciliation. The 2026 Henry selection for EIKA follows the final
map and graphic over the conflicting Bencotto article. It links to the
edition overview. The 2025 貳玖甜室 entry uses the judges' shop name in
place of a mismatched map title. No Google Places queries are needed to
build, test or view this snapshot.

### Dessert unit prices

The optional `docs/data/sweet-prices.json` snapshot keys each quote by
stable award venue ID and exact item name. Store the integer amount in TWD
for one serving, source label, HTTPS URL, date checked and optional variant
note. The check date is not the menu effective date. Where the same item
recurs across editions the quote is shared. Never divide gift boxes,
whole cakes or set menus to fabricate a unit price. Retain unknowns.
Review portions, branch and price context before adding a new quote.
The buckets end at 300, 500, 800 and 1,200 inclusive. A venue can match
several prices. A specific item query narrows the price match to that item.
IG-only venues have no award prices. The snapshot is maintained separately
from the scheduled IG refresh.

## Installed web app

The manifest uses relative paths so it also works at the GitHub Pages project
path. The main icon restores the last mode, both filter panels and map view
using device-local storage. The food and dessert shortcuts choose a mode.
The date shortcut applies the six dessert categories and three exclusions,
with at least two votes in the latest edition and no gray pins. Launching
from this shortcut clears any previous dessert search and price constraints. Opening a
normal browser link does not restore installed-app filters.

Test with `/?app=1` on localhost. The scoped worker revalidates the page,
scripts and styles at launch, and shows retry instructions if offline.
Maps and venue data require connectivity. No tile or credential cache is
maintained by the worker. After changing these files, check the published
manifest, installability and shortcut URLs in Chrome.
