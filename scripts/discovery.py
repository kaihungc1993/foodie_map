"""Flat search terms and one independent score per reviewer and venue."""
import re
from statistics import mean

from parsers.dining import recommendation

# Use only the part of a roundup about the current venue. Avoid inferring
# preparation from an ingredient, or yakiniku from skewers.
TERMS = {
    "壽司": r"握壽司|鮨|寿司|sushi",
    "串燒": r"串燒|串焼|烤串|串串|燒鳥|焼き?鳥|yakitori",
    "燒鳥": r"燒鳥|焼き?鳥|焼とり|yakitori",
    "爐端燒": r"爐端燒|炉端焼|robata",
    "地雞": r"地雞|地鶏",
    "生蠔": r"(?<!烤)(?<!炸)(?<!煎)(?<!蒸)生(?:蠔|牡蠣)(?!煎|炸|燒|湯|鍋)|raw oysters?",
    "牡蠣": r"生蠔|牡蠣|蚵仔|oysters?",
    "貝類": r"蛤蜊|鮑魚|赤貝|鳥貝|北寄貝|帆立貝|扇貝|干貝|象拔蚌|牡蠣|生蠔",
    "螃蟹": r"螃蟹|毛蟹|大閘蟹|松葉蟹|帝王蟹|紅蟳|處女蟳|花蟹|蟹宴|蟹懷石",
    "帝王蟹": r"帝王蟹|鱈場蟹|タラバガニ|king crab",
    "水煮蟹": r"水煮(?:松葉|帝王|毛)?蟹|茹で蟹",
    "海膽": r"海膽|海胆|雲丹|うに",
    "白子": r"白子|shirako",
    "生白子": r"生白子|白子刺身|白子生吃",
    "法式甜點": r"法式甜點|法甜|pâtisserie",
    "水果": r"水果|果物",
}
PATTERNS = {k: re.compile(v, re.I) for k, v in TERMS.items()}


def search_tags(restaurant):
    parts = [restaurant["name"]]
    for post in restaurant["posts"]:
        parts.append(post.get("tagline" if post.get("roundup") else "caption"))
    text = "\n".join(filter(None, parts))
    return [tag for tag, pattern in PATTERNS.items() if pattern.search(text)]


def percentile(score, histogram):
    """Midrank keeps tied scores together. Never estimate from the preview batch."""
    if score is None or not histogram:
        return None
    below = sum(n for value, n in histogram.items() if float(value) < score)
    tied = sum(n for value, n in histogram.items() if float(value) == score)
    return round(100 * (below + tied / 2) / sum(histogram.values()), 5)


RICE_REFILLS = re.compile(
    r"白飯(?:可|可以|免費|無限|自由|提供|不限量|自助){0,3}"
    r"(?:續碗|續飯|吃到飽|無限供應|無限續|免費續|不限量)|(?<!不提供)免費續飯"
)


def enrich(restaurant, calibration):
    restaurant["tags"] = search_tags(restaurant)
    # Match explicit serving information, never infer fullness from price.
    for post in restaurant["posts"]:
        text = post.get("tagline" if post.get("roundup") else "caption") or ""
        if RICE_REFILLS.search(text):
            restaurant["rice_refills"] = True
        if re.search(r"僅供應套餐|只提供套餐|無菜單|套餐限定|僅提供套餐|板前套餐|omakase|懷石|会席料理", text, re.I):
            restaurant["fixed_menu"] = True
    ranks = []
    for author, review in restaurant["reviews"].items():
        hist = calibration.get("accounts", {}).get(author, {}).get("histogram")
        score = None if review.get("rating_derived") else review.get("rating")
        rank = review["pr"] = percentile(score, hist)
        if rank is not None:
            ranks.append(rank)
        if review.get("recommendation") is None and rank is not None and rank >= 75:
            review["recommendation"] = True
            review["recommendation_source"] = "percentile"
        elif review.get("recommendation") is not None:
            review["recommendation_source"] = "caption"
    restaurant["map_pr"] = mean(ranks) if ranks else None
    restaurant["recommendation_count"] = sum(
        v.get("recommendation") is True for v in restaurant["reviews"].values())
