import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build
import discovery
import calibrate


class DiscoveryTests(unittest.TestCase):
    def test_midrank(self):
        hist = {"3": 1, "4": 2, "5": 1}
        self.assertEqual(discovery.percentile(4, hist), 50)
        self.assertEqual(discovery.percentile(5, hist), 87.5)
        self.assertIsNone(discovery.percentile(5, None))
        self.assertIsNone(discovery.percentile(None, hist))

    def test_no_double_count_or_imputation(self):
        reviews = {
            "a": {"rating": 4, "recommendation": False},
            "b": {"rating": 3},
            "c": {"rating": None, "recommendation": True},
            "d": {"rating": 4, "rating_derived": True},
            "e": {"rating": 9},
        }
        r = {"reviews": reviews, "posts": [], "name": "Cafe"}
        calibration = {"accounts": {a: {"histogram": {"3": 1, "4": 1}} for a in "abcd"}}
        discovery.enrich(r, calibration)
        self.assertEqual(r["map_pr"], 50)
        self.assertEqual(r["recommendation_count"], 1)
        self.assertNotIn("d", calibrate.ratings_by_account([r]))
        self.assertIsNone(reviews["e"]["pr"])

    def test_duplicate_visits_and_currency(self):
        posts = [dict(source_account="a", timestamp="2026-01", price_min=3000,
                      price_max=5000, currency="JPY", rating=4),
                 dict(source_account="a", timestamp="2026-02", rating=5)]
        r = {"name": "A", "posts": posts}
        build.apply_reviews(r, "a")
        discovery.enrich(r, {"accounts": {"a": {"histogram": {"4": 1, "5": 1}}}})
        self.assertEqual(r["recommendation_count"], 1)
        self.assertEqual(r["map_pr"], 75)
        self.assertEqual(r["currency"], "JPY")

    def test_preparation_and_roundup_boundaries(self):
        r = {"name": "焼き鳥", "posts": [
            {"caption": "炸白子 烤生蠔 和牛"},
            {"roundup": True, "caption": "生白子 生蠔", "tagline": "水煮帝王蟹"}]}
        tags = set(discovery.search_tags(r))
        self.assertTrue({"串燒", "燒鳥", "帝王蟹", "水煮蟹"} <= tags)
        self.assertFalse({"燒肉", "生白子", "生蠔"} & tags)


class LocationTests(unittest.TestCase):
    def test_fallback_requires_location_and_name(self):
        a = dict(name="店 A", lat=25, lng=121, address="台北一號")
        self.assertTrue(build.location_match(a, dict(a, name="店A", lat=25.0001)))
        for change in [dict(name="店 B"), dict(lat=25.01), dict(address="台北二號"),
                       dict(lat=None), dict(_status="CLOSED_PERMANENTLY")]:
            self.assertFalse(build.location_match(a, dict(a, **change)))
        self.assertFalse(build.location_match(dict(a, place_id="a"), dict(a, place_id="b")))

    def test_roundup_refills_do_not_leak(self):
        r = {"name": "A", "posts": [{"caption": "白飯吃到飽", "roundup": True,
                                     "tagline": "僅提供套餐"}], "reviews": {}}
        discovery.enrich(r, {})
        self.assertNotIn("rice_refills", r)
        self.assertTrue(r["fixed_menu"])
