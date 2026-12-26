"""Invariants of the reviewed 500甜 snapshot, independent of Google or Instagram."""
import json
import unittest
from pathlib import Path

DATA = Path(__file__).resolve().parents[1] / "docs" / "data"


class SweetAwardsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        data = json.loads((DATA / "sweets.json").read_text(encoding="utf-8"))
        cls.editions = data["editions"]
        cls.venues = data["venues"]

    def test_complete_editions(self):
        for year, expected in {"2025": 357, "2026": 387}.items():
            self.assertIn(year, self.editions)
            shops = [r for r in self.venues if year in r["years"]]
            self.assertEqual(len(shops), expected)
            votes = []
            for shop in shops:
                items = shop["years"][year]
                self.assertTrue(items)
                for item in items:
                    self.assertTrue(item["name"] and item["judges"])
                    for judge in item["judges"]:
                        self.assertTrue(judge["name"] and judge["article"].isdigit())
                        votes.append((shop["id"], item["name"], judge["article"]))
            self.assertEqual(len(votes), 500)
            self.assertEqual(len(set(votes)), len(votes))

    def test_shop_identity_and_coordinates(self):
        self.assertEqual(len({r["id"] for r in self.venues}), len(self.venues))
        linked = [r["igId"] for r in self.venues if "igId" in r]
        self.assertEqual(len(linked), len(set(linked)))
        for r in self.venues:
            self.assertTrue(r["name"] and r["years"])
            self.assertLessEqual(r["years"].keys(), self.editions.keys())
            self.assertEqual("lat" in r, "lng" in r)
            if "lat" in r:
                self.assertTrue(21 < r["lat"] < 27 and 118 < r["lng"] < 123, r["name"])

    def test_history_and_items(self):
        for name, expected in [
            ("1789", [2, 0]), ("在室甜點", [1, 1]), ("畬室", [16, 9]), ("某某甜點", [8, 9])
        ]:
            shop, = [r for r in self.venues if r["name"].startswith(name)]
            self.assertEqual([
                sum(len(item["judges"]) for item in shop["years"].get(year, []))
                for year in ("2025", "2026")
            ], expected)
        shop = next(r for r in self.venues if r["name"].startswith("某某甜點"))
        by_item = {i["name"]: len(i["judges"]) for i in shop["years"]["2026"]}
        self.assertEqual(by_item["大溪地香草聖多諾黑"], 4)

    def test_price_sources_and_item_identity(self):
        from datetime import date
        from urllib.parse import urlparse

        prices = json.loads((DATA / "sweet-prices.json").read_text(encoding="utf-8"))["venues"]
        by_id = {r["id"]: r for r in self.venues}
        self.assertTrue(prices)
        for venue_id, quoted in prices.items():
            items = {i["name"] for yearly in by_id[venue_id]["years"].values() for i in yearly}
            self.assertTrue(quoted)
            self.assertLessEqual(quoted.keys(), items)
            for price in quoted.values():
                self.assertIsInstance(price["amount"], int)
                self.assertGreater(price["amount"], 0)
                self.assertTrue(price["source"])
                self.assertEqual(urlparse(price["url"]).scheme, "https")
                self.assertTrue(urlparse(price["url"]).hostname)
                date.fromisoformat(price["checked"])
