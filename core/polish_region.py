"""Assign a stable, randomly selected Polish city to each emulator.

GPS is sent to the emulator console; it does not change network/IP geolocation.
The country locale property takes effect on a subsequent Android boot. Do not
change hardware, bootloader, GPU or other load-bearing Android properties.
"""
import random
import re
import subprocess

import config
from core import emulator_console

CITIES = {
    "Warszawa": (52.2297, 21.0122),
    "Kraków": (50.0647, 19.9450),
    "Łódź": (51.7592, 19.4560),
    "Wrocław": (51.1079, 17.0385),
    "Poznań": (52.4064, 16.9252),
    "Gdańsk": (54.3520, 18.6466),
    "Szczecin": (53.4285, 14.5528),
    "Lublin": (51.2465, 22.5684),
    "Katowice": (50.2649, 19.0238),
    "Białystok": (53.1325, 23.1688),
    "Toruń": (53.0138, 18.5984),
    "Rzeszów": (50.0413, 21.9990),
}


def choose_city(existing=None):
    """Return a catalogued city; never accept arbitrary saved coordinates."""
    if existing in CITIES:
        return existing
    return random.SystemRandom().choice(tuple(CITIES))


def apply_region(serial, city):
    """Apply settings best-effort, returning individual outcomes and errors."""
    if city not in CITIES:
        raise ValueError("Unknown Polish city")
    match = re.fullmatch(r"emulator-(\d+)", str(serial or ""))
    result = {"city": city, "country": "PL", "gps": False,
              "location_enabled": False, "timezone": False,
              "locale_property": False, "errors": []}
    if not match:
        result["errors"].append("GPS: not an emulator serial")
    else:
        lat, lon = CITIES[city]
        result["gps"] = emulator_console.send_commands(int(match.group(1)), [f"geo fix {lon} {lat}"])
        if not result["gps"]:
            result["errors"].append("GPS: " + (emulator_console.last_error or "console command failed"))

    def shell(label, args):
        try:
            proc = subprocess.run([config.ADB_PATH, "-s", serial, "shell", *args],
                                  capture_output=True, text=True, timeout=10)
            if proc.returncode:
                result["errors"].append(f"{label}: {(proc.stderr or proc.stdout or 'adb failed').strip()}")
                return False
            return True
        except (OSError, subprocess.TimeoutExpired) as exc:
            result["errors"].append(f"{label}: {exc}")
            return False

    result["location_enabled"] = shell("location service", ["cmd", "location", "set-location-enabled", "true"])

    # Disable automatic time-zone detection so a network-provided zone does not
    # overwrite Europe/Warsaw. Location and network geolocation are separate.
    auto_off = shell("automatic time zone", ["settings", "put", "global", "auto_time_zone", "0"])
    tz_set = shell("time zone", ["cmd", "alarm", "set-timezone", "Europe/Warsaw"])
    result["timezone"] = auto_off and tz_set
    result["locale_property"] = shell("locale", ["setprop", "persist.sys.locale", "pl-PL"])
    return result
