"""Conservative caption extraction for reviewers without a fixed star rubric."""

import re
import unicodedata

import common

from .jc_foodidi import cjk_number

PARSER_VERSION = 2
ACCOUNTS = (
    "kh_fineding", "vanessafoodies", "bonnie.eat", "t.b_foodie",
    "jffff__", "maokaishungry", "alaze.hamster.devours.food",
)
VISITS = re.compile(r"\s*(初|首|\d+|[一二三四五六七八九十]+)訪$")
PIN = re.compile(r"^📍\s*(.+)")
LIST_ENTRY = re.compile(r"^(\d{1,2})[.、]\s+(.{1,70})$")
KH_AXIS = re.compile(r"^(環境|餐點|服務|整體)\s*[:：]\s*((?:★[ \t]*){1,5}☆?[ \t]*)(?:（[^）]*）)?$", re.M)
HAMSTER_SCORE = re.compile(r"^(?:🐹)?🌟\s*(10|[0-9](?:\.\d+)?)\s*/\s*10\b", re.M)
TB_AXIS = re.compile(r"■\s*(美味|美感|體驗|性價)\s*[｜|]\s*([0-5](?:\.\d+)?)\s*/\s*5\b")
NUMBER = r"(?:\d{1,3}(?:,\d{3})+|\d+)"
PRICE = re.compile(
    rf"(?P<unit>NT\$|TWD|NTD|新[臺台]幣|US\$|USD|HK\$|HKD|JPY|¥|\$)?\s*"
    rf"(?P<lo>{NUMBER})(?:\s*[-~至–]\s*\$?(?P<hi>{NUMBER}))?"
    r"(?![\d,\.])\s*(?P<suffix>日圓|円|元|JPY|TWD|USD)?\s*(?P<fee>\+?\s*10%)?",
    re.I,
)
UNITS = {"NT$": "TWD", "NTD": "TWD", "TWD": "TWD", "US$": "USD",
         "USD": "USD", "HK$": "HKD", "HKD": "HKD", "JPY": "JPY",
         "円": "JPY", "日圓": "JPY"}
TAIWAN = re.compile(r"[臺台](?:灣|北|中|南|東)|新北|高雄|桃園|新竹|宜蘭|基隆|彰化|嘉義|屏東|花蓮|🇹🇼")
JAPAN = re.compile(r"東京|京都|大阪|日本|福岡|🇯🇵")
PERSON = re.compile(r"人均|每[人位]|一[人位]|每客|[/／]\s*(?:人|位|客)|per person", re.I)
SET_MENU = re.compile(r"套餐|午餐|晚餐|午間|晚間|晚宴|懷石|omakase|course|set menu|tasting menu", re.I)
NON_MEAL = re.compile(r"低消|訂金|加購|酒水|搭酒|配酒|酒搭|pairing|折扣|折抵|優惠碼|加價", re.I)
NEGATIVE = re.compile(r"不(?:會再訪|會想再訪|值得專程|會推薦|推薦這家)|不再訪|踩雷了|最難吃的|無回訪意願")
POSITIVE = re.compile(r"值得(?:特地|專程)(?:來|去|吃|一訪|造訪)|(?:我的|心中)愛店|強烈推薦這家|一定會再訪")


def recommendation(text):
    """Require a venue-level statement, not food adjectives or dish praise."""
    if NEGATIVE.search(text):
        return False
    if POSITIVE.search(text):
        return True
    return None


def currency_of(match, text, hint):
    unit = (match["unit"] or "").upper()
    suffix = (match["suffix"] or "").upper()
    explicit = UNITS.get(unit) or UNITS.get(suffix)
    if explicit:
        return explicit
    if unit == "¥":
        return "JPY" if hint == "JPY" or JAPAN.search(text) else None
    if unit in ("新臺幣", "新台幣"):
        return "TWD"
    if hint:
        return hint
    if TAIWAN.search(text) and not re.search(r"🇯🇵|🇺🇸|🇭🇰|香港|美國", text):
        return "TWD"
    return None


def menu_price(line, account, text, hint):
    """Only accept a per-person or set menu amount, or a total with party size."""
    if NON_MEAL.search(line):
        return None
    for match in PRICE.finditer(line):
        if not match["unit"] and not match["suffix"]:
            continue
        prefix = line[:match.start()].strip()
        suffix = line[match.end():].strip()
        party = re.match(r"/\s*(\d+)\s*[位人]", suffix)
        package = re.search(r"([二三四五六七八九十\d]+)人(?:份|餐|晚餐|午餐|套餐|同行)", prefix)
        people = 1
        if party:
            people = int(party[1])
        elif package:
            people = cjk_number(package[1])
        elif re.search(r"雙人|兩人", prefix):
            people = 2
        elif re.search(r"total|總共|合計", prefix, re.I):
            continue
        elif not (PERSON.search(prefix[-10:]) or PERSON.match(suffix)
                  or SET_MENU.search(prefix[-10:])
                  or (account in {"alaze.hamster.devours.food", "maokaishungry"}
                      and prefix == "💰" and "杯" not in suffix)
                  or (account == "maokaishungry" and not prefix and match["fee"] and not suffix)
                  or (account == "bonnie.eat" and prefix in ("🦀", "🍴", "💰"))):
            continue
        currency = currency_of(match, text, hint)
        if not currency or not people:
            continue
        lo = int(match["lo"].replace(",", ""))
        hi = int((match["hi"] or match["lo"]).replace(",", ""))
        if lo <= 0 or hi < lo:
            continue
        multiplier = 1.10 if match["fee"] else 1
        return (round(lo * multiplier / people), round(hi * multiplier / people), currency)
    return None


def name_for(account, lines, tag=None):
    if not lines:
        return None
    first = lines[0]
    title = re.match(r"^《([^》]+)》", first)
    if title:
        return title[1].strip()
    if account == "kh_fineding":
        parts = re.split(r"[｜|]", first)
        if len(parts) >= 3:
            return parts[1].strip(" 🌟⭐️")
    elif account == "t.b_foodie":
        if first.startswith("/") or re.search(r"[！？?!]", first):
            if tag and not common.is_landmark(tag):
                return tag
            if "___" in first:
                return first.split("___")[-1].strip()
            heading = re.match(r"^/\s*(.+?)\s+-\s+(?:台北|台中|高雄|Taipei)\s*[|｜]", first)
            if heading:
                return heading[1].strip()
            parts = re.split(r"[|｜]", first)
            if len(parts) == 1 or re.search(r"[！？?!]", parts[-1]):
                return None
            return re.split(r"\s+[-–—]\s+", parts[-1])[-1].strip().rstrip(". ")
        return re.split(r"\s+[-–—|｜]\s*", first)[0].strip()
    elif account == "jffff__":
        title = re.match(r"^【\s*(.+?)\s*】", first)
        if title:
            return title[1]
    else:
        if account == "maokaishungry" and sum(bool(PIN.match(line)) for line in lines) == 1:
            lines = [line for line in lines if PIN.match(line)]
        for line in lines[:3]:
            pin = PIN.match(line)
            if pin:
                name = pin[1].split(" @")[0].strip()
                if re.match(r"^(地址|電話|營業時間|訂位)[：:]", name):
                    continue
                if account == "alaze.hamster.devours.food":
                    name = re.split(r"\s+VIP\s+", name)[0]
                return name
    return None


def meal_prices(lines, account, context, hint):
    prices = []
    for line in lines:
        price = menu_price(unicodedata.normalize("NFKC", line), account, context, hint)
        if price:
            prices.append(price)
    if not prices or len({p[2] for p in prices}) != 1:
        return {}
    return {"price_min": min(p[0] for p in prices),
            "price_max": max(p[1] for p in prices), "currency": prices[0][2]}


def roundup_venues(lines, account, hint):
    """Require a sequential numbered list under a multi-venue heading."""
    if not lines or not re.search(r"推薦|提案|[家間]必吃|懶人包|合輯|兩間", lines[0]):
        return []
    headings = []
    for i, line in enumerate(lines):
        if account == "t.b_foodie" and line[0] in "➊➋➌➍➎" and "兩間" in lines[0]:
            line = str("➊➋➌➍➎".index(line[0]) + 1) + ". " + line[1:].strip().split(" (")[0]
        entry = LIST_ENTRY.match(line)
        if entry and int(entry[1]) == len(headings) + 1:
            headings.append((i, entry[2]))
    if len(headings) < 2:
        return []
    venues = []
    for index, (start, name) in enumerate(headings):
        stop = headings[index + 1][0] if index + 1 < len(headings) else len(lines)
        section = lines[start + 1:stop]
        context = "\n".join([lines[0], *section])
        venues.append({"name": name, "blurb": " ".join(section)[:220],
                       **meal_prices(section, account, context, hint)})
    return venues


def parse(post):
    account = post["ownerUsername"]
    text = post.get("caption") or ""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    tag = post.get("locationName")
    name = name_for(account, lines, tag) or tag
    if name == "Taipei, Taiwan" and "@orii_matcha" in text:
        name = "ORII MATCHA"
    visit = VISITS.search(name) if name else None
    if visit and visit.start() == 0:
        name, visit = tag or name, None
    if visit:
        name = name[:visit.start()].strip().rstrip("/").strip()
    out = {
        "name": name or None,
        "visits": cjk_number(visit[1]) if visit else None,
        "pin_count": 1 if name else 0,
        "rating": None,
        "tagline": None,
        "dishes": [],
        "price_min": None,
        "price_max": None,
        "currency": None,
        "recommendation": recommendation(text),
    }
    addresses = [m[1].strip() for line in lines if (m := re.match(
        r"^(?:■|📍)?\s*(?:地址\s*[：:|｜]\s*)?([台臺新高桃宜彰嘉屏南花苗雲基][^ ]{1,3}[市縣].{2,40}號[^，。]{0,12})$", line))]
    if len(addresses) == 1:
        out["extras"] = {"address_text": addresses[0]}
    venues = roundup_venues(lines, account, post.get('currency'))
    if venues:
        out.update(name=None, venues=venues, pin_count=len(venues), recommendation=None)
        return out
    if account == "kh_fineding":
        axes = {key: value.count("★") + (0.5 if "☆" in value else 0)
                for key, value in KH_AXIS.findall(text) if value.count("★") + value.count("☆") <= 5}
        out.update(rating_axes=axes, rating=axes.get("整體"))
    elif account == "t.b_foodie":
        out["rating_axes"] = {k: float(v) for k, v in TB_AXIS.findall(text) if float(v) <= 5}
    elif account == "alaze.hamster.devours.food":
        score = HAMSTER_SCORE.search(text)
        if score:
            out.update(rating=float(score[1]), rating_scale=10)
    context = text + "\n" + (post.get("locationName") or "")
    out.update(meal_prices(lines, account, context, post.get("currency")))
    return out
