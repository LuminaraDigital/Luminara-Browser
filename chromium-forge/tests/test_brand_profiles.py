"""Runtime brand profiles do not require a Chromium rebuild."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from forge.brand_profiles import apply_brand, list_brand_profiles, load_brand_profile, run_brand_command
from forge.cli import main
from forge.models import ForkProfile


class TestBrandProfiles(unittest.TestCase):
    def test_lsi_and_suite_overlay_fork_fields_only(self) -> None:
        names = list_brand_profiles()
        self.assertIn("lsi", names)
        self.assertIn("suite", names)
        base = ForkProfile()
        original_chromium = base.chromium_version
        for name in ("lsi", "suite"):
            brand = load_brand_profile(name)
            updated = apply_brand(base, brand)
            self.assertEqual(updated.brand_name, brand["display_name"])
            self.assertEqual(updated.slug, brand["slug"])
            self.assertEqual(updated.chromium_version, original_chromium)
            self.assertEqual(base.brand_name, "Luminara Browser")
            self.assertTrue(str(brand["start_url"]).startswith("https://"))

    def test_cli_lists_profiles_and_write_fork_is_local(self) -> None:
        listed = main(["brand-profile", "--list"])
        self.assertEqual(listed, 0)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            code = main(["--forge-root", str(root), "brand-profile", "--write-fork", "lsi"])
            self.assertEqual(code, 0)
            saved = json.loads((root / "fork.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["brand_name"], "LSI Browser")
            self.assertEqual(saved["slug"], "lsi-browser")
            self.assertEqual(saved["chromium_version"], ForkProfile().chromium_version)
        with patch.dict(os.environ, {"LUMINARA_BRAND_PROFILE": "suite"}):
            from forge.brand_profiles import active_brand_summary

            summary = active_brand_summary()
            self.assertEqual(summary["product"], "Luminara Suite")
            self.assertFalse(summary["requires_chromium_rebuild"])
        self.assertEqual(run_brand_command(type("Args", (), {"forge_root": None, "list": True, "show": "", "write_fork": ""})()), 0)
        from forge.brand_profiles import profiles_dir

        self.assertTrue((profiles_dir() / "lsi.json").is_file())
        self.assertEqual(load_brand_profile("lsi")["start_url"], "https://luminarasi.app")
        # Non-editable wheel fallback when profiles/ directory is absent on disk
        with tempfile.TemporaryDirectory() as empty_dir, patch("forge.brand_profiles.profiles_dir", return_value=Path(empty_dir)):
            self.assertEqual(list_brand_profiles(), ["lsi", "luminara", "suite"])
            self.assertEqual(load_brand_profile("lsi")["start_url"], "https://luminarasi.app")
            self.assertEqual(load_brand_profile("luminara")["product"], "Luminara Browser")


if __name__ == "__main__":
    unittest.main()
