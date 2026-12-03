#!/usr/bin/env python3
"""Regression tests for hook setup failure and console acknowledgement."""
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core import emulator_console as console
from core import hook_manager as hm


class HookReliabilityTest(unittest.TestCase):
    def manager(self):
        mgr = hm.HookManager('emulator-5560')
        mgr._verify_frida_ready = lambda: True
        mgr.stop_session = lambda *_: None
        mgr.inject_hooks = lambda *a, **k: True
        return mgr

    def test_gate_failure_is_not_reported_as_success(self):
        mgr = self.manager()
        mgr._enable_spawn_gating = lambda identity: False
        self.assertFalse(mgr.inject_system_wide({}))
        self.assertIn('gating', mgr.last_error.lower())

    def test_timed_out_worker_cleans_up_late_gate(self):
        mgr = self.manager()
        release = threading.Event()
        cleaned = threading.Event()
        mgr._enable_spawn_gating = lambda identity: (release.wait(5) and True)
        mgr.disable_spawn_gating = lambda: (cleaned.set() or True, 'disabled')
        original_join = threading.Thread.join
        def short_join(thread, timeout=None):
            return original_join(thread, 0.02 if timeout == 8.0 else timeout)
        try:
            with patch.object(threading.Thread, 'join', short_join):
                self.assertFalse(mgr.inject_system_wide({}))
            self.assertIn('timed out', mgr.last_error)
            self.assertIn('emulator-5560', hm._SPAWN_GATING_SETUP_PENDING)
            release.set()
            self.assertTrue(cleaned.wait(2))
        finally:
            release.set()

    def test_existing_app_count_ignores_failed_injections(self):
        mgr = self.manager()
        fake = type('D', (), {'enumerate_processes': lambda self: [
            type('P', (), {'name': 'org.example.app'})()]})()
        mgr._frida_device = lambda *a, **k: fake
        mgr.inject_hooks = lambda *a, **k: False
        with patch.dict(sys.modules, {'frida': object()}):
            self.assertEqual(mgr._hook_running_apps({}), 0)

    def test_console_no_ack_is_failure(self):
        fake_socket = unittest.mock.MagicMock()
        replies = iter([b'Android Console\nOK\n', b''])
        with patch.object(console.socket, 'create_connection', return_value=fake_socket), \
             patch.object(console, '_read_until_marker', side_effect=lambda *a, **k: next(replies)):
            self.assertFalse(console.send_commands(5554, ['geo fix 21 52']))
            self.assertIn('acknowledge', console.last_error)


if __name__ == '__main__':
    unittest.main()
