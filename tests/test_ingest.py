"""Deterministic checks for new reviewers and preview-to-production handoff."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import common
import crawl
import extract
import parsers


def sample(owner, caption):
    return {
        "ownerUsername": owner,
        "caption": caption,
        "url": f"https://www.instagram.com/{owner}/p/Photo123/",
        "timestamp": "2026-12-01T00:00:00Z",
    }


class DiningTests(unittest.TestCase):
    def test_all_sources_have_parsers(self):
        self.assertEqual(set(common.account_names()), set(parsers.accounts()))
        self.assertNotIn("chelsealife__", parsers.accounts())

    def test_dining_templates(self):
        examples = [
            ("kh_fineding", "🇹🇼｜頤宮🌟🌟🌟｜台北·大同\nTotal $23000 / 6位",
             "頤宮", 3833, 3833, "TWD"),
            ("bonnie.eat", "📍輝室\n午餐 NT$1,680+10%\n晚餐 NT$2,480＋10%",
             "輝室", 1848, 2728, "TWD"),
            ("maokaishungry", "📍Café Kitsuné\n雙人晚餐配套$2940\n#台北",
             "Café Kitsuné", 1470, 1470, "TWD"),
            ("vanessafoodies", "📍FUGU\n包廂低消 NT$23,840+10%\n每位 NT$2,980+10%",
             "FUGU", 3278, 3278, "TWD"),
            ("t.b_foodie", "CHEZ CALVERT - Tokyo 東京\n■ 價格｜套餐 ¥57,200 起",
             "CHEZ CALVERT", 57200, 57200, "JPY"),
            ("jffff__", "【 ROUGH CUTS 】\n最難吃的牛排", "ROUGH CUTS", None, None, None),
            ("alaze.hamster.devours.food", "2026.05.17\n📍Coast 二訪\n💰$3980+10%\n#台北",
             "Coast", 4378, 4378, "TWD"),
        ]
        for owner, caption, name, low, high, code in examples:
            with self.subTest(owner=owner):
                out = parsers.parse(sample(owner, caption))
                self.assertEqual((out["name"], out["price_min"], out["price_max"], out["currency"]),
                                 (name, low, high, code))
                self.assertIsNone(out["rating"])
                if owner == "jffff__":
                    self.assertIs(out["recommendation"], False)

    def test_totals_dishes_and_ambiguous_dollars_are_not_per_head(self):
        out = parsers.parse(sample("kh_fineding", "🇹🇼｜A｜台北\nTotal $8000-9000\n麵 $580✨"))
        self.assertIsNone(out["price_min"])
        out = parsers.parse(sample("bonnie.eat", "📍A\n每人 $580"))
        self.assertIsNone(out["price_min"])

    def test_axes_and_explicit_overall(self):
        kh = parsers.parse(sample("kh_fineding", "🇹🇼｜A｜台北\n服務：★ ★ ★\n整體：★ ★ ★ ★"))
        self.assertEqual(kh["rating"], 4)
        tb = parsers.parse(sample("t.b_foodie", "A - Tokyo\n■ 美味｜4.6 / 5 ■ 體驗｜4.5 / 5"))
        self.assertEqual(tb["rating_axes"], {"美味": 4.6, "體驗": 4.5})
        self.assertIsNone(tb["rating"])

    def test_ten_point_score_and_negative_verdict(self):
        review = parsers.parse(sample(
            "alaze.hamster.devours.food", "📍Cafe VIP 客席\n🌟6.9/10 （無回訪意願）"))
        self.assertEqual(review["rating"], 6.9)
        self.assertEqual(review["rating_scale"], 10)
        self.assertIs(review["recommendation"], False)
        self.assertEqual(review["name"], "Cafe")

    def test_roundup_not_aggregated_as_a_single_venue(self):
        out = parsers.parse(sample(
            "vanessafoodies",
            "台北下午茶提案\n1. A\n每人 NT$2,980+10%\n包廂低消 NT$23,840+10%"
            "\n2. B\n每位新臺幣1,880元＋10%服務費\n每位新臺幣2,488元＋10%服務費"))
        self.assertEqual([v["name"] for v in out["venues"]], ["A", "B"])
        self.assertIsNone(out["price_min"])
        self.assertEqual([(v["price_min"], v["price_max"], v["currency"])
                          for v in out["venues"]], [(3278, 3278, "TWD"), (2068, 2737, "TWD")])


class IngestionTests(unittest.TestCase):
    def test_url_dedup_and_filtered_collaborator(self):
        posts = {}
        first = sample("bonnie.eat", "📍A")
        second = sample("vanessafoodies", "📍B")
        crawl.ingest(posts, [first, second], ["bonnie.eat"], offline=True)
        crawl.ingest(posts, [dict(first, id="12345", caption="📍A edited")], ["bonnie.eat"])
        self.assertEqual(list(posts), ["Photo123"])
        self.assertEqual(posts["Photo123"]["caption"], "📍A edited")

    def test_bad_batch_preserves_file_and_rejects_wrong_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / "sample.json"
            first = sample("bonnie.eat", "📍A")
            source.write_text(json.dumps([first, dict(first, shortCode="wrong")]))
            with (patch.object(common, "RAW_POSTS", folder / "posts.json"),
                  patch.object(sys, "argv", ["crawl.py", "--import-json", str(source)])):
                with self.assertRaisesRegex(ValueError, "Shortcode"):
                    crawl.main()
                self.assertFalse(common.RAW_POSTS.exists())

    def test_no_automatic_replay_of_ambiguous_billable_timeout(self):
        with patch.object(crawl.requests, "post", side_effect=crawl.requests.ReadTimeout) as post:
            with self.assertRaises(crawl.requests.ReadTimeout):
                crawl.fetch("token", "bonnie.eat", 40)
            post.assert_called_once()

    def test_import_and_offline_preview_reprocessed_online(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / "sample.json"
            source.write_text(json.dumps([sample("bonnie.eat", "📍A\n套餐 NT$500")]))
            with (
                patch.object(common, "RAW_POSTS", folder / "posts.json"),
                patch.object(common, "EXTRACTED", folder / "extracted.json"),
                patch.object(common, "VENUES", folder / "venues.json"),
                patch.object(common, "load_env"),
                patch.object(common, "require_env") as key,
                patch.object(extract.openai, "OpenAI"),
                patch.object(extract, "classify_openai") as classify,
            ):
                with patch.object(sys, "argv", ["crawl.py", "--import-json", str(source)]):
                    crawl.main()
                with patch.object(sys, "argv", ["extract.py", "--offline"]):
                    extract.main()
                key.assert_not_called()
                self.assertTrue(common.read_json(common.EXTRACTED, {})["Photo123"]["preview"])
                classify.return_value = {"Photo123": {"is_restaurant": True, "categories": []}}
                with patch.object(sys, "argv", ["extract.py", "--provider", "openai"]):
                    extract.main()
                    extract.main()
                    classify.assert_called_once()
                    posts = common.read_json(common.RAW_POSTS, {})
                    posts["Photo123"]["caption"] += "\nnew food"
                    common.write_json(common.RAW_POSTS, posts)
                    extract.main()
                self.assertEqual(classify.call_count, 2)
                self.assertNotIn("preview", common.read_json(common.EXTRACTED, {})["Photo123"])


class BackfillTemplates(unittest.TestCase):
    def test_independent_axes_and_half_stars(self):
        review = parsers.parse(sample('kh_fineding', '🇹🇼｜餐廳｜台北\n服務：★ ★ ★ ★ ★\n整體：★ ★ ★ ★ ☆ '))
        self.assertEqual(review['rating'], 4.5)
        self.assertEqual(review['rating_axes']['服務'], 5)
        self.assertIsNone(parsers.parse(sample('kh_fineding', '整體：★★★★★☆'))['rating'])
        self.assertEqual(parsers.parse(sample('alaze.hamster.devours.food', '📍A\n🐹🌟7.5/10'))['rating'], 7.5)

    def test_multiple_venues_in_old_template(self):
        review = parsers.parse(sample('t.b_foodie', '兩間新餐廳\n➊ A\n■ 地址｜台北市松山區一號\n➋ B (10月開幕)\n介紹'))
        self.assertEqual([v['name'] for v in review['venues']], ['A', 'B'])
        self.assertIsNone(review['name'])

    def test_landmark_and_early_headline(self):
        self.assertTrue(common.is_landmark('Taipei, Taiwan'))
        self.assertFalse(common.is_area_only({'locationName':'疆羊大道'}, {'name':'疆羊大道'}))
        review = parsers.parse(sample('bonnie.eat', '《欣葉俱樂部》\n餐點'))
        self.assertEqual(review['name'], '欣葉俱樂部')


class BudgetTests(unittest.TestCase):
    @patch("crawl.requests.get")
    def test_budget_reserves_unfiltered_result_count(self, get):
        get.return_value.json.return_value = {"data": {
            "limits": {"maxMonthlyUsageUsd": 5},
            "current": {"monthlyUsageUsd": 4.73}}}
        crawl.check_budget("test", 100)
        with self.assertRaises(SystemExit):
            crawl.check_budget("test", 101)

    @patch("crawl.requests.post")
    def test_actor_request_has_cost_cap(self, post):
        post.return_value.status_code = 200
        post.return_value.json.return_value = []
        crawl.fetch("test", "kh_fineding", 100)
        self.assertEqual(post.call_args.kwargs["params"]["maxTotalChargeUsd"], "0.2700")
