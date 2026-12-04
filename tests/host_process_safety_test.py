#!/usr/bin/env python3
"""Avoid broad process termination when cleaning up an AVD."""
import sys
import unittest
import types
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core.device_manager import DeviceManager

class Proc:
    def __init__(self, pid, name, args):
        self.info = {'pid': pid, 'name': name, 'cmdline': args}

class HostSafetyTest(unittest.TestCase):
    def test_only_matching_emulator_processes_are_targeted(self):
        processes = [Proc(101, 'qemu-system-x86_64.exe', ['qemu-system-x86_64.exe', '-avd', 'my_avd']),
                     Proc(102, 'emulator.exe', ['emulator.exe', '-avd', 'other_avd']),
                     Proc(103, 'vpn-emulator-helper.exe', ['vpn-emulator-helper.exe', 'my_avd'])]
        mgr = DeviceManager()
        fake_psutil = types.SimpleNamespace(process_iter=lambda fields: processes)
        with patch.dict(sys.modules, {'psutil': fake_psutil}), \
             patch.object(DeviceManager, '_kill_process_tree') as kill, \
             patch('core.device_manager.subprocess.run') as run:
            mgr._force_kill_avd_processes('my_avd')
        kill.assert_called_once_with(101)
        run.assert_not_called()

    def test_webcam_discovery_is_not_automatic(self):
        script = (Path(__file__).resolve().parent.parent / 'gui/static/js/app.js').read_text()
        startup = script[script.index("document.addEventListener('DOMContentLoaded'"):script.index('async function copyText')]
        self.assertNotIn('loadCameraSources()', startup)
        html = (Path(__file__).resolve().parent.parent / 'gui/templates/index.html').read_text()
        self.assertIn('onclick="loadCameraSources()"', html)

if __name__ == '__main__': unittest.main()
