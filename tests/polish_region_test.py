#!/usr/bin/env python3
"""Offline tests for per-device Polish region and emulator console handling."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core import polish_region as region


class PolishRegionTest(unittest.TestCase):
    def test_only_catalogued_cities_and_stable_choice(self):
        for _ in range(100):
            city = region.choose_city()
            self.assertIn(city, region.CITIES)
            self.assertEqual(region.choose_city(city), city)
        self.assertIn(region.choose_city("Berlin"), region.CITIES)

    @patch("core.polish_region.subprocess.run")
    @patch("core.polish_region.emulator_console.send_commands", return_value=True)
    def test_commands_target_correct_emulator(self, console, run):
        run.return_value = SimpleNamespace(returncode=0, stdout="", stderr="")
        report = region.apply_region("emulator-5560", "Kraków")
        console.assert_called_once_with(5560, ["geo fix 19.945 50.0647"])
        self.assertEqual(report["country"], "PL")
        self.assertTrue(report["gps"] and report["timezone"] and report["locale_property"])
        for call in run.call_args_list:
            self.assertEqual(call.args[0][1:3], ["-s", "emulator-5560"])
        self.assertEqual(report["errors"], [])

    @patch("core.polish_region.subprocess.run")
    @patch("core.polish_region.emulator_console.send_commands")
    def test_invalid_serial_does_not_touch_another_console(self, console, run):
        run.return_value = SimpleNamespace(returncode=0, stdout="", stderr="")
        report = region.apply_region("not-an-emulator", "Warszawa")
        console.assert_not_called()
        self.assertFalse(report["gps"])
        self.assertTrue(report["errors"])

    @patch("core.polish_region.subprocess.run")
    @patch("core.polish_region.emulator_console.send_commands", return_value=False)
    def test_failures_are_not_reported_as_success(self, console, run):
        run.return_value = SimpleNamespace(returncode=1, stdout="", stderr="permission denied")
        report = region.apply_region("emulator-5554", "Warszawa")
        self.assertFalse(report["gps"])
        self.assertFalse(report["timezone"])
        self.assertFalse(report["locale_property"])
        self.assertGreaterEqual(len(report["errors"]), 3)

    def test_invalid_city_rejected(self):
        with self.assertRaises(ValueError):
            region.apply_region("emulator-5554", "Berlin")


if __name__ == "__main__":
    unittest.main()
