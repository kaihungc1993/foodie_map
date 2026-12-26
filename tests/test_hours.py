"""Offline checks for the weekly business-status rotation."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import common
import hours

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)


def observation(days, status="OPERATIONAL"):
    return {"checked_at": (NOW - timedelta(days=days)).isoformat(),
            "business_status": status, "status": "OK"}


class RotationTests(unittest.TestCase):
    def test_thresholds_and_oldest_first(self):
        cache = {"old": observation(90), "recent": observation(89),
                 "temp": observation(30, "CLOSED_TEMPORARILY"),
                 "temp-recent": observation(29, "CLOSED_TEMPORARILY"),
                 "closed": observation(365, "CLOSED_PERMANENTLY"),
                 "closed-recent": observation(364, "CLOSED_PERMANENTLY"),
                 "legacy": {"business_status": "OPERATIONAL"}}
        self.assertEqual(hours.select_places(cache, cache, NOW, 160),
                         ["legacy", "closed", "old", "temp"])
        self.assertEqual(len(hours.select_places(cache, cache, NOW, 160, refresh=True)), 7)

    def test_split_budget_no_duplicates_and_spillover(self):
        cache = {f"old{i}": observation(100) for i in range(100)}
        places = list(cache) + [f"new{i}" for i in range(100)]
        selected = hours.select_places(places * 2, cache, NOW, 160)
        self.assertEqual(len(set(selected)), 160)
        self.assertEqual(sum(pid in cache for pid in selected), 80)
        self.assertEqual(len(hours.select_places(["new"] + list(cache), cache, NOW, 160)), 101)

    @patch("hours.time.sleep")
    @patch("hours.fetch")
    def test_failure_and_reopening(self, fetch, sleep):
        cache = {pid: observation(400, "CLOSED_PERMANENTLY") for pid in "abcde"}
        fetch.side_effect = [hours.requests.Timeout(), {"status": "NOT_FOUND"},
                             {"status": "OK", "business_status": None},
                             {"status": "OK", "business_status": "OPERATIONAL"}]
        self.assertEqual(hours.update_places("key", list("abcd"), cache, NOW), 3)
        self.assertEqual(cache["d"], observation(0))
        for pid in "abc":
            self.assertEqual(cache[pid], {**observation(400, "CLOSED_PERMANENTLY"),
                                          "last_attempt_at": NOW.isoformat()})
        self.assertEqual(hours.select_places(cache, cache, NOW, 1), ["e"])

    @patch("hours.time.sleep")
    @patch("hours.fetch")
    def test_partial_batch_saved_on_quota_error(self, fetch, sleep):
        fetch.side_effect = [{"status": "OK", "business_status": "CLOSED_TEMPORARILY"},
                             SystemExit("quota")]
        geo = {pid: {"status": "OK", "place_id": pid} for pid in "ab"}
        with tempfile.TemporaryDirectory() as tmp:
            with (patch.object(common, "HOURS", Path(tmp) / "hours.json"),
                  patch.object(common, "GEOCACHE", Path(tmp) / "geo.json"),
                  patch.object(common, "require_env", return_value="key"),
                  patch.object(sys, "argv", ["hours.py"])):
                common.write_json(common.GEOCACHE, geo)
                with self.assertRaises(SystemExit):
                    hours.main()
                saved = common.read_json(common.HOURS, {})
                self.assertEqual(saved["a"]["business_status"], "CLOSED_TEMPORARILY")
                self.assertNotIn("b", saved)
