#!/usr/bin/env python3
"""Pixel 8 Pro hook payload regression tests; no Android device required."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core.hook_manager import _hardware_payload
from profiles.hardware_specs import hardware_spec


class PixelProfileTest(unittest.TestCase):
    def test_retail_values(self):
        spec = _hardware_payload({"model": "Pixel 8 Pro", "brand": "Google"})
        self.assertEqual(spec["soc"], "Google Tensor G3")
        self.assertEqual(spec["gpu"], "Mali-G715 MC10")
        self.assertEqual(spec["ram_reported_mb"], 12 * 1024)
        self.assertEqual(spec["cpu_cores"], 9)
        self.assertEqual((spec["screen"]["width"], spec["screen"]["height"]), (1344, 2992))

    def test_incomplete_saved_profile_is_filled(self):
        spec = _hardware_payload({"model": "Pixel 8 Pro", "brand": "Google",
                                  "hardware_specs": {"ram_reported_mb": 12288, "screen": {"dpi": 489}}})
        self.assertEqual(spec["soc"], "Google Tensor G3")
        self.assertEqual(spec["screen"]["width"], 1344)
        self.assertEqual(spec["screen"]["height"], 2992)

    def test_old_other_model_specs_are_replaced(self):
        spec = _hardware_payload({"model": "Pixel 8 Pro", "brand": "Google",
                                  "hardware_specs": hardware_spec("Pixel 8", "Google")})
        self.assertEqual(spec["matched_model"], "Pixel 8 Pro")
        self.assertEqual(spec["ram_reported_mb"], 12288)

    def test_explicit_honest_mode_is_preserved(self):
        spec = hardware_spec("Pixel 8 Pro", "Google", real_ram_mb=4096, mode="honest")
        payload = _hardware_payload({"model": "Pixel 8 Pro", "brand": "Google", "hardware_specs": spec})
        self.assertEqual(payload["ram_reported_mb"], 4096)
        self.assertEqual(payload["ram_mode"], "honest")


if __name__ == "__main__":
    unittest.main()
