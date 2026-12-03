#!/usr/bin/env python3
"""Protect the Settings resume path when disarming Frida fails."""
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import core.hook_manager as hm
from core.settings_doctor import SettingsHealth

SERIAL = 'emulator-5554'


class GateSafetyTest(unittest.TestCase):
    def tearDown(self):
        with hm._LIVE_LOCK:
            hm._SPAWN_GATING_ARMED.discard(SERIAL)
            hm._SPAWN_GATING_DEVICES.pop(SERIAL, None)
            hm._SPAWN_GATING_IDENTITIES.pop(SERIAL, None)
            janitor = hm._SPAWN_GATING_JANITORS.pop(SERIAL, None)
            if janitor:
                janitor[0].set()

    def test_failed_disable_keeps_resume_path(self):
        class Device:
            def enumerate_pending_spawn(self):
                return []
            def disable_spawn_gating(self):
                raise RuntimeError('transport error')
            def off(self, *_):
                raise AssertionError('must keep callback')
        import threading
        device = Device()
        stop = threading.Event()
        callback = object()
        hm._SPAWN_GATING_ARMED.add(SERIAL)
        hm._SPAWN_GATING_DEVICES[SERIAL] = (device, callback)
        hm._SPAWN_GATING_JANITORS[SERIAL] = (stop,)
        fake = types.ModuleType('frida')
        mgr = hm.HookManager(SERIAL)
        with patch.dict(sys.modules, {'frida': fake}), patch.object(mgr, '_frida_device', return_value=device):
            ok, detail = mgr.disable_spawn_gating()
        self.assertFalse(ok)
        self.assertIn('transport error', detail)
        self.assertIn(SERIAL, hm._SPAWN_GATING_ARMED)
        self.assertIs(hm._SPAWN_GATING_DEVICES[SERIAL][1], callback)
        self.assertFalse(stop.is_set())

    def test_enumeration_failure_preserves_callback_and_does_not_disarm(self):
        class Device:
            def enumerate_pending_spawn(self):
                raise RuntimeError('enumeration failed')
            def disable_spawn_gating(self):
                raise AssertionError('must not disarm without resuming')
        device = Device()
        hm._SPAWN_GATING_ARMED.add(SERIAL)
        hm._SPAWN_GATING_DEVICES[SERIAL] = (device, object())
        mgr = hm.HookManager(SERIAL)
        with patch.dict(sys.modules, {'frida': types.ModuleType('frida')}), \
             patch.object(mgr, '_frida_device', return_value=device):
            ok, detail = mgr.disable_spawn_gating()
        self.assertFalse(ok)
        self.assertIn('enumeration failed', detail)
        self.assertIn(SERIAL, hm._SPAWN_GATING_ARMED)
        self.assertIn(SERIAL, hm._SPAWN_GATING_DEVICES)

    def test_failed_rollback_does_not_kill_armed_server(self):
        mgr = hm.HookManager(SERIAL)
        with patch.object(mgr, 'disable_spawn_gating', return_value=(False, 'offline')), \
             patch.object(mgr, '_restart_frida_server_for_rollback') as stop:
            mgr._abandon_spawn_gating()
            stop.assert_not_called()

    def test_protections_stop_when_known_gate_cannot_be_cleared(self):
        hm._SPAWN_GATING_ARMED.add(SERIAL)
        mgr = hm.HookManager(SERIAL)
        with patch.object(mgr, 'wait_for_device', return_value=True), \
             patch.object(mgr, 'disable_spawn_gating', return_value=(False, 'offline')), \
             patch.object(mgr, 'start_frida_server') as start:
            self.assertFalse(mgr.apply_all_protections({}))
            start.assert_not_called()

    def test_repair_does_not_claim_gate_disabled_on_error(self):
        doc = SettingsHealth(SERIAL)
        with patch('core.hook_manager.detach_device_sessions'), \
             patch.object(hm.HookManager, 'disable_spawn_gating', return_value=(False, 'offline')), \
             patch.object(doc, '_shell') as shell:
            ok, detail = doc._repair_frida()
        self.assertFalse(ok)
        self.assertIn('offline', detail)
        shell.assert_not_called()


if __name__ == '__main__':
    unittest.main()
