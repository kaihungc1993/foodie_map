"""The local root and the production GitHub Pages subdirectory must both work."""
import json
from pathlib import Path
import struct
import unittest
from urllib.parse import urljoin

DOCS = Path(__file__).resolve().parents[1] / "docs"


class AppInstallationTest(unittest.TestCase):
    def setUp(self):
        self.manifest = json.loads((DOCS / "manifest.webmanifest").read_text(encoding="utf-8"))

    def test_launch_urls(self):
        app = self.manifest
        self.assertEqual(app["display"], "standalone")
        for root in ("http://localhost:8000/", "https://kaihungc1993.github.io/foodie_map/"):
            self.assertEqual(urljoin(root, app["scope"]), root)
            self.assertEqual(urljoin(root, app["id"]), root)
            self.assertEqual(urljoin(root, app["start_url"]), root + "?app=1")
            self.assertEqual([urljoin(root, s["url"]) for s in app["shortcuts"]], [
                root + "?app=1&mode=food",
                root + "?app=1&mode=dessert",
                root + "?app=1&mode=dessert&preset=date",
            ])

    def test_png_sizes(self):
        icons = self.manifest["icons"]
        self.assertTrue({"192x192", "512x512"} <= {i["sizes"] for i in icons if "purpose" not in i})
        self.assertTrue(any(i.get("purpose") == "maskable" for i in icons))
        for item in [self.manifest, *self.manifest["shortcuts"]]:
            for icon in item["icons"]:
                data = (DOCS / icon["src"]).read_bytes()
                self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
                self.assertEqual("%dx%d" % struct.unpack(">II", data[16:24]), icon["sizes"])
