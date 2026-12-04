"""Discover camera IDs using the Android emulator, on Windows and other hosts."""
import re
import subprocess

import config


def list_webcams(timeout=10):
    """Return (sources, error). Emulator IDs, not OS device indexes, are used."""
    try:
        result = subprocess.run([str(config.EMULATOR_PATH), '-webcam-list'],
                                capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return [], f"Could not query emulator webcams: {exc}"
    text = (result.stdout or '') + '\n' + (result.stderr or '')
    if result.returncode != 0:
        return [], f"Emulator webcam discovery failed: {text.strip()[:300] or 'unknown error'}"
    # Typical output: Camera 'webcam0' is connected to device '...'.
    webcams = list(dict.fromkeys(re.findall(r'\bwebcam\d+\b', text, re.IGNORECASE)))
    webcams = [name.lower() for name in webcams]
    return webcams, None if webcams else 'No webcams reported by the Android emulator'
