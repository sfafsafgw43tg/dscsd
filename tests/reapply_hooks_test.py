#!/usr/bin/env python3
"""Regression test: re-applying hooks while they are already applied.

Pressing "Hooks" a second time (every GUI request builds a NEW HookManager)
used to do two bad things:

  1. ``_enable_spawn_gating`` registered ANOTHER "spawn-added" handler on the
     same Frida device, because ``_spawn_gating_enabled`` is an *instance*
     flag the new HookManager cannot see. N Hooks presses -> N handlers ->
     every app launch raced N injection workers against the same process
     (the ``_LIVE_SESSIONS`` dedup check is check-then-attach, not atomic),
     and the old handler closures leaked forever.

  2. ``_run_script`` attached a second Frida session to an already-hooked
     process and loaded the script a second time (double hooks), orphaning
     the first session.

Re-application must be idempotent: one handler, identity updated, and an
already-hooked process is reported as hooked without a second attach.
"""
import sys
import types
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fake_sdk import setup_fake_sdk  # noqa: E402

setup_fake_sdk()

import core.hook_manager as hm  # noqa: E402
from core.hook_manager import HookManager  # noqa: E402

SERIAL = "emulator-5554"
failures = []


def check(label, ok, detail=""):
    if ok:
        print(f"[PASS] {label}")
    else:
        print(f"[FAIL] {label}" + (f" — {detail}" if detail else ""))
        failures.append(label)


class FakeDevice:
    """Minimal Frida device double: records handler/attach/spawn calls."""

    id = SERIAL

    def __init__(self):
        self.handlers = []
        self.attach_calls = 0
        self.spawn_calls = 0
        self.gating_calls = 0

    def query_system_parameters(self):
        return {}

    def on(self, event, cb):
        self.handlers.append((event, cb))

    def off(self, event, cb):
        self.handlers.remove((event, cb))

    def enable_spawn_gating(self):
        self.gating_calls += 1

    def disable_spawn_gating(self):
        pass

    def enumerate_pending_spawn(self):
        return []

    def enumerate_processes(self):
        return []

    def attach(self, pid):
        self.attach_calls += 1
        raise RuntimeError("attach must not be called in this test")

    def spawn(self, args):
        self.spawn_calls += 1
        raise RuntimeError("spawn must not be called in this test")

    def resume(self, pid):
        pass


def install_fake_frida(dev):
    fake = types.ModuleType("frida")
    fake.get_device = lambda serial, timeout=10: dev
    fake.get_usb_device = lambda timeout=10: dev
    sys.modules["frida"] = fake


def reset_registries():
    with hm._LIVE_LOCK:
        hm._LIVE_SESSIONS.clear()
        hm._SPAWN_GATING_DEVICES.clear()
        hm._SPAWN_GATING_ARMED.clear()
        hm._SPAWN_GATING_IDENTITIES.clear()
        for stop, *_ in hm._SPAWN_GATING_JANITORS.values():
            stop.set()
        hm._SPAWN_GATING_JANITORS.clear()


# ---------------------------------------------------------------------------
# 1. _enable_spawn_gating is idempotent across HookManager instances
# ---------------------------------------------------------------------------
reset_registries()
dev = FakeDevice()
install_fake_frida(dev)

results = []
for run in (1, 2, 3):
    mgr = HookManager(SERIAL)
    results.append(mgr._enable_spawn_gating({"model": f"M{run}"}))

check("every _enable_spawn_gating call reports success", all(results))
check("three Hooks presses register exactly ONE spawn handler",
      len(dev.handlers) == 1, f"got {len(dev.handlers)}")
check("enable_spawn_gating called exactly once on the device",
      dev.gating_calls == 1, f"got {dev.gating_calls}")
check("the gate is armed process-wide", SERIAL in hm._SPAWN_GATING_ARMED)
check("the latest identity wins for the existing handler",
      hm._SPAWN_GATING_IDENTITIES.get(SERIAL) == {"model": "M3"},
      f"got {hm._SPAWN_GATING_IDENTITIES.get(SERIAL)}")

# A real callback dispatches the latest identity to the worker rather than
# failing before thread creation. Protected processes are resumed untouched.
import threading
received = []
event = threading.Event()
original_worker = hm.HookManager._spawn_inject_worker
def record_worker(self, device, serial, pid, pkg, identity, protected, renderer):
    received.append((pid, pkg, protected, renderer))
    event.set()
hm.HookManager._spawn_inject_worker = record_worker
try:
    dev.handlers[0][1](types.SimpleNamespace(pid=101, identifier="com.example.app"))
    check("spawn callback dispatches worker", event.wait(2) and received == [(101, "com.example.app", False, False)])
finally:
    hm.HookManager._spawn_inject_worker = original_worker

# ---------------------------------------------------------------------------
# 2. disable_spawn_gating clears the identity registry too
# ---------------------------------------------------------------------------
mgr = HookManager(SERIAL)
ok, _detail = mgr.disable_spawn_gating()
check("disable_spawn_gating succeeds", ok)
check("disable clears the armed set", SERIAL not in hm._SPAWN_GATING_ARMED)
check("disable clears the identity registry",
      SERIAL not in hm._SPAWN_GATING_IDENTITIES)
check("disable clears the pinned device", SERIAL not in hm._SPAWN_GATING_DEVICES)
check("disable unregisters the handler", not dev.handlers)

# After a disable, arming again must register a fresh handler (not be
# short-circuited by stale state).
mgr = HookManager(SERIAL)
check("re-arm after disable works", mgr._enable_spawn_gating({"model": "M4"}))
check("re-arm registers one active handler",
      len(dev.handlers) == 1, f"got {len(dev.handlers)}")
mgr.disable_spawn_gating()

# ---------------------------------------------------------------------------
# 3. _run_script never double-injects an already-hooked process
# ---------------------------------------------------------------------------
reset_registries()
dev = FakeDevice()
install_fake_frida(dev)
mgr = HookManager(SERIAL)
mgr.resolve_serial = lambda: SERIAL

hm._LIVE_SESSIONS[(SERIAL, "com.example.app")] = {"session": object(), "pid": 1234}
check("_run_script on an already-hooked package returns True",
      mgr._run_script("com.example.app", "/* js */") is True)
check("no attach attempted for the already-hooked package",
      dev.attach_calls == 0, f"got {dev.attach_calls}")
check("no spawn attempted for the already-hooked package",
      dev.spawn_calls == 0, f"got {dev.spawn_calls}")

# A package with NO live session must not take the already-hooked shortcut:
# with an empty process list it reports "not currently running" instead.
check("a non-hooked package is not reported as already hooked",
      mgr._run_script("com.example.other", "/* js */",
                      prefer_attach=True) is False)

# ---------------------------------------------------------------------------
# 4. detach_device_sessions drops that serial's sessions (server restart)
# ---------------------------------------------------------------------------
hm._LIVE_SESSIONS[(SERIAL, "com.example.app")] = {"session": object(), "pid": 1234}
hm._LIVE_SESSIONS[("emulator-9999", "com.example.app")] = {"session": object(), "pid": 9}
hm.detach_device_sessions(SERIAL)
check("detach_device_sessions removes this serial's sessions",
      (SERIAL, "com.example.app") not in hm._LIVE_SESSIONS)
check("detach_device_sessions leaves other serials alone",
      ("emulator-9999", "com.example.app") in hm._LIVE_SESSIONS)

# ---------------------------------------------------------------------------
# 5. The full GUI path: inject_system_wide x3 -> still one handler
# ---------------------------------------------------------------------------
reset_registries()
dev = FakeDevice()
install_fake_frida(dev)

for _ in range(3):
    mgr = HookManager(SERIAL)
    mgr.start_frida_server = lambda: True
    mgr.wait_for_device = lambda timeout=15: True
    mgr.inject_system_wide({})

check("three inject_system_wide runs register exactly ONE spawn handler",
      len(dev.handlers) == 1, f"got {len(dev.handlers)}")
check("three inject_system_wide runs enable gating exactly once",
      dev.gating_calls == 1, f"got {dev.gating_calls}")

reset_registries()

if failures:
    print(f"\n{len(failures)} FAILURE(S): {failures}")
    sys.exit(1)
print("\nAll re-apply-hooks checks passed.")
