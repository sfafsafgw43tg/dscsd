/**
 * AntiDetect Emulator - Frontend JavaScript
 */

// Socket.IO connection (the CDN may be unreachable in an offline desktop
// app; the UI also polls, so a no-op stub keeps everything working).
const socket = (typeof io !== 'undefined')
    ? io()
    : { on: () => {}, emit: () => {} };

// State
let devices = [];
let models = {};
let deviceSearchQuery = '';
let deviceStatusFilter = 'all'; // 'all' | 'running' | 'stopped'

// Per-device in-flight actions to prevent accidental double-clicks:
// name -> 'launching' | 'spoofing' | 'hooking' | 'stopping' | 'deleting'
const busyActions = new Map();

// Proxy panel state (on the card). `proxyDrafts` keeps what the user is typing
// across the 1.2s re-render, `proxyEditing` records panels the user opened.
const proxyDrafts = new Map();
const proxySchemes = new Map();
const proxyEditing = new Set();

// Camera defaults saved via Settings; prefill for the Create Device form.
let cameraDefaults = { front: 'emulated', back: 'virtualscene' };

// Auto-root default saved via Settings; prefill for the Create Device form.
let autoRootDefault = true;

// Where the last card press started ({action, name, at}). The grid re-renders
// on every poll, so a click can otherwise be lost between mousedown and
// mouseup - which reads as "the button does nothing".
let pressedAction = null;

// Single dispatcher for every button/tag on a device card.
function runCardAction(action, name) {
    if (!action || !name) return;
    if (action === 'launch') launchDevice(name);
    else if (action === 'stop') stopDevice(name);
    else if (action === 'kill') killDevice(name);
    else if (action === 'spoof') applyAntidetect(name);
    else if (action === 'hooks') applyFridaHooks(name);
    else if (action === 'restore') restoreDeviceState(name);
    else if (action === 'recover') recoverDevice(name);
    else if (action === 'details') showDeviceDetails(name);
    else if (action === 'delete') deleteDevice(name);
}

// Safe HTML & attribute escaping helpers
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeAttr(value) {
    return escapeHtml(value);
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    loadModels();
    loadCameraSources();
    refreshStatus();  // Load devices + ADB + Frida status

    // Socket events
    socket.on('connect', () => console.log('Connected to server'));
    socket.on('devices_updated', (data) => {
        devices = data;
        renderDevices();
    });
    socket.on('restore_finished', (payload) => {
        if (payload && payload.device) {
            showToast(
                payload.success
                    ? `Restored ${payload.device}: ${payload.message}`
                    : `Could not restore ${payload.device}: ${payload.message}`,
                payload.success ? 'success' : 'warning'
            );
            loadDevices();
        }
    });
    socket.on('hooks_updated', (payload) => {
        if (payload && payload.name) {
            // This is the launch path's "hooks finished" event. It MUST clear
            // the busy flag: it was only ever set, never cleared, so the
            // button stayed at "Hooking…" forever while the badge correctly
            // showed "✓ Hooks" (one event said done, the other never did).
            if (busyActions.get(payload.name) === 'hooking') {
                busyActions.delete(payload.name);
                renderDevices();
            }
            if (payload.applied) {
                showToast(`Frida hooks active on ${payload.name}`, 'success');
            } else if (payload.error) {
                showToast(`Frida hooks failed on ${payload.name}: ${payload.error}`, 'warning');
            }
        }
        refreshStatus();
    });

    // Event delegation for device card buttons & clickable tags (safe for any device name)
    const grid = document.getElementById('devicesGrid');
    if (grid) {
        grid.addEventListener('click', (e) => {
            // --- proxy panel (on the card) -------------------------------
            const toggle = e.target.closest('[data-proxy-toggle]');
            if (toggle) {
                toggleProxy(toggle.dataset.proxyToggle);
                return;
            }
            const applyBtn = e.target.closest('[data-proxy-apply]');
            if (applyBtn) {
                applyProxy(applyBtn.dataset.proxyApply);
                return;
            }
            const copyProxy = e.target.closest('[data-proxy-copy]');
            if (copyProxy) {
                const dev = devices.find(d => d.name === copyProxy.dataset.proxyCopy);
                if (dev && dev.proxy) copyText(dev.proxy, 'Proxy');
                return;
            }
            // The grid re-renders every 10s *and* on every action, which
            // replaces the buttons under the pointer. A click whose mousedown
            // landed on the old node and whose mouseup lands on the new one
            // fires on the grid itself - losing the action entirely, which
            // looks exactly like "I click Launch and nothing happens".
            // Recover the action from where the press started.
            if (!e.target.closest('[data-action]') && pressedAction) {
                const pressed = pressedAction;
                pressedAction = null;
                if (pressed.at > Date.now() - 1500) {
                    runCardAction(pressed.action, pressed.name);
                }
                return;
            }
            // A disabled button swallows its own clicks, but the card is the
            // only thing the user sees - so explain the no-op instead of
            // leaving a dead-looking button. (This was the "Launch does
            // nothing" report.)
            const dead = e.target.closest('.btn[aria-disabled="true"], .btn[disabled]');
            if (dead) {
                const action = dead.dataset.action;
                const who = dead.dataset.device || 'this device';
                showToast(
                    action === 'launch'
                        ? `Launch isn't available for ${who} right now — see Details for the reason.`
                        : `That action is busy for ${who} — wait for the current step to finish.`,
                    'warning'
                );
                return;
            }
            const target = e.target.closest('[data-action]');
            if (!target) return;
            runCardAction(target.dataset.action, target.dataset.device);
        });

        // Remember where a press started so a re-render between mousedown and
        // mouseup cannot swallow the click.
        grid.addEventListener('pointerdown', (e) => {
            const pressed = e.target.closest('[data-action]');
            pressedAction = pressed
                ? { action: pressed.dataset.action, name: pressed.dataset.device, at: Date.now() }
                : null;
        }, true);
    }

    // Event delegation for Details modal actions (Copy, Cameras, Proxy, Hook app, Regenerate, Crash log)
    const detailsEl = document.getElementById('deviceDetails');
    if (detailsEl) {
        detailsEl.addEventListener('click', (e) => {
            const copyBtn = e.target.closest('[data-copy-value]');
            if (copyBtn) {
                copyText(copyBtn.dataset.copyValue, copyBtn.dataset.copyLabel || 'Value');
                return;
            }
            const copyLogBtn = e.target.closest('[data-copy-log]');
            if (copyLogBtn) {
                const pre = document.getElementById('detailsLogPre');
                if (pre) copyText(pre.textContent || '', 'Emulator log');
                return;
            }
            const saveCamBtn = e.target.closest('[data-save-cameras]');
            if (saveCamBtn) {
                saveCameras(saveCamBtn.dataset.saveCameras);
                return;
            }
            const presetBtn = e.target.closest('[data-camera-preset]');
            if (presetBtn) {
                applyCameraPreset(presetBtn.dataset.cameraPreset);
                return;
            }
            const saveProxyBtn = e.target.closest('[data-save-proxy]');
            if (saveProxyBtn) {
                saveProxy(saveProxyBtn.dataset.saveProxy, false);
                return;
            }
            const clearProxyBtn = e.target.closest('[data-clear-proxy]');
            if (clearProxyBtn) {
                saveProxy(clearProxyBtn.dataset.clearProxy, true);
                return;
            }
            const regenBtn = e.target.closest('[data-regen-identity]');
            if (regenBtn) {
                regenerateIdentity(regenBtn.dataset.regenIdentity);
                return;
            }
            const hookPkgBtn = e.target.closest('[data-hook-package]');
            if (hookPkgBtn) {
                hookCustomPackage(hookPkgBtn.dataset.hookPackage);
                return;
            }
            const crashLogBtn = e.target.closest('[data-load-crash-log]');
            if (crashLogBtn) {
                loadCrashLog(crashLogBtn.dataset.loadCrashLog);
            }
            const verifyBtn = e.target.closest('[data-verify-pipeline]');
            if (verifyBtn) { verifyPipeline(verifyBtn.dataset.verifyPipeline); return; }

            const settingsHealthBtn = e.target.closest('[data-check-settings]');
            if (settingsHealthBtn) {
                checkSettingsHealth(settingsHealthBtn.dataset.checkSettings);
                return;
            }
            const airplaneBtn = e.target.closest('[data-airplane]');
            if (airplaneBtn) {
                setAirplane(airplaneBtn.dataset.device, airplaneBtn.dataset.airplane)
                    .catch(() => showToast('Could not change airplane mode', 'error'));
            }
        });
    }

    // Typing in a proxy field: remember the draft (the card re-renders every
    // 1.2-10s) and show what was parsed, so a "valid" URL can never be called
    // invalid without saying why.
    document.addEventListener('input', (e) => {
        const input = e.target.closest('[data-proxy-input]');
        if (!input) return;
        const name = input.dataset.proxyInput;
        proxyDrafts.set(name, input.value);
        const m = input.value.trim().match(/^([a-zA-Z0-9+.-]+):\/\//);
        if (m) {
            const typedScheme = m[1].toLowerCase();
            if (['http', 'https', 'socks5', 'socks4'].includes(typedScheme)) {
                proxySchemes.set(name, typedScheme);
                const sel = document.querySelector(`[data-proxy-scheme="${CSS.escape(name)}"]`);
                if (sel && sel.value !== typedScheme) sel.value = typedScheme;
            }
        }
        renderProxyFeedback(name, withSelectedScheme(name, input.value));
    });
    document.addEventListener('change', (e) => {
        const sel = e.target.closest('[data-proxy-scheme]');
        if (!sel) return;
        const name = sel.dataset.proxyScheme;
        const scheme = sel.value;
        proxySchemes.set(name, scheme);
        const input = document.querySelector(`[data-proxy-input="${CSS.escape(name)}"]`);
        if (input && input.value.trim()) {
            const cur = input.value.trim();
            const updated = cur.includes('://')
                ? cur.replace(/^[a-zA-Z0-9+.-]+:\/\//, `${scheme}://`)
                : `${scheme}://${cur}`;
            input.value = updated;
            proxyDrafts.set(name, updated);
            renderProxyFeedback(name, updated);
        }
    });
    document.addEventListener('keydown', (e) => {
        const input = e.target.closest('[data-proxy-input]');
        if (!input) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            applyProxy(input.dataset.proxyInput);
        } else if (e.key === 'Escape') {
            input.blur();
        }
    });

    // Auto-refresh status & device state every 10 seconds
    setInterval(refreshStatus, 10000);
});

async function copyText(text, label = 'Value') {
    if (!text || text === 'N/A') {
        showToast(`No ${label.toLowerCase()} to copy`, 'info');
        return;
    }
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        showToast(`${label} copied to clipboard`, 'success');
    } catch (err) {
        showToast(`Could not copy ${label}`, 'error');
    }
}

// =========================================
// ANTIDETECT STATUS FUNCTIONS
// =========================================

async function refreshStatus() {
    await Promise.all([
        loadDevices(),
        checkAdbStatus(),
        checkFridaStatus()
    ]);
}

async function manualRefresh() {
    const btn = document.getElementById('headerRefreshBtn');
    if (btn) {
        btn.disabled = true;
        btn.classList.add('spin');
    }
    try {
        await refreshStatus();
        showToast('Status refreshed', 'info');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.classList.remove('spin');
        }
    }
}

async function checkAdbStatus() {
    try {
        const response = await fetch('/api/status/adb');
        const data = await response.json();

        const card = document.getElementById('adbStatus');
        const indicator = card.querySelector('.status-indicator');
        const text = card.querySelector('.status-text');

        if (data.connected) {
            indicator.className = 'status-indicator connected';
            text.textContent = `Connected (${data.devices.length} device${data.devices.length > 1 ? 's' : ''})`;
        } else {
            indicator.className = 'status-indicator disconnected';
            text.textContent = data.error || 'No devices connected';
        }
    } catch (error) {
        console.error('ADB status check failed:', error);
    }
}

function currentDeviceSerial() {
    // Prefer a running device, then any device that already knows its serial.
    const ordered = [...devices].sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0));
    for (const device of ordered) {
        if (device.serial) return device.serial;
    }
    return null;
}

async function checkFridaStatus() {
    try {
        const serial = currentDeviceSerial();
        const url = serial
            ? `/api/status/frida?serial=${encodeURIComponent(serial)}`
            : '/api/status/frida';
        const response = await fetch(url);
        const data = await response.json();

        const card = document.getElementById('fridaStatus');
        const indicator = card.querySelector('.status-indicator');
        const text = card.querySelector('.status-text');
        const installBtn = document.getElementById('fridaInstallBtn');
        const fileBtn = document.getElementById('fridaFileBtn');

        if (!data.serial) {
            indicator.className = 'status-indicator disconnected';
            text.textContent = 'No device (start an emulator)';
            if (!fridaInstallInFlight) {
                installBtn.style.display = 'inline-flex';
                installBtn.textContent = 'Install';
                fileBtn.style.display = 'inline-flex';
            }
            return;
        }

        if (fridaInstallInFlight) {
            return;  // installFrida() owns the button until it resolves
        }

        if (data.running) {
            const ver = data.remote_version || data.version || data.server_version;
            indicator.className = 'status-indicator connected';
            text.textContent = `Running on ${data.serial}${ver ? ` (v${ver})` : ''}`;
            installBtn.style.display = 'none';
            fileBtn.style.display = 'none';
        } else if (data.installed) {
            indicator.className = 'status-indicator warning';
            text.textContent = `Installed on ${data.serial} (not running)`;
            installBtn.style.display = 'inline-flex';
            installBtn.textContent = 'Start Frida';
            fileBtn.style.display = 'none';
        } else if (data.downloaded) {
            indicator.className = 'status-indicator warning';
            text.textContent = 'Downloaded (not installed)';
            installBtn.style.display = 'inline-flex';
            installBtn.textContent = 'Install Frida';
            fileBtn.style.display = 'inline-flex';
        } else {
            indicator.className = 'status-indicator disconnected';
            text.textContent = `Not installed (${data.serial})`;
            installBtn.style.display = 'inline-flex';
            installBtn.textContent = 'Download & Install';
            fileBtn.style.display = 'inline-flex';
        }

        if (data.last_error) {
            installBtn.title = data.last_error;
        }
    } catch (error) {
        console.error('Frida status check failed:', error);
    }
}

let fridaInstallInFlight = false;

async function installFrida(localPath) {
    const btn = document.getElementById('fridaInstallBtn');
    const fileBtn = document.getElementById('fridaFileBtn');
    if (fridaInstallInFlight) return;   // double-click guard
    fridaInstallInFlight = true;
    btn.disabled = true;
    if (fileBtn) fileBtn.disabled = true;
    btn.textContent = 'Installing…';

    const payload = {};
    const serial = currentDeviceSerial();
    if (serial) payload.serial = serial;
    if (localPath) payload.local_path = localPath;

    try {
        const response = await fetch('/api/frida/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (!data.success) {
            showToast(data.error || 'Installation failed to start', 'error');
            fridaInstallInFlight = false;
            btn.disabled = false;
            if (fileBtn) fileBtn.disabled = false;
            await checkFridaStatus();
            return;
        }
        showToast('Installing frida-server on the device…', 'info');
        await pollFridaInstall();
    } catch (error) {
        showToast('Installation failed: ' + error, 'error');
    } finally {
        fridaInstallInFlight = false;
        btn.disabled = false;
        if (fileBtn) fileBtn.disabled = false;
        await checkFridaStatus();
    }
}

async function pollFridaInstall() {
    for (let attempt = 0; attempt < 240; attempt++) {  // ~6 minutes
        await new Promise(resolve => setTimeout(resolve, 1500));
        let status;
        try {
            const response = await fetch('/api/frida/install/status');
            status = await response.json();
        } catch (error) {
            continue;
        }
        if (status.running) continue;

        if (status.ok) {
            showToast('Frida server installed and running', 'success');
        } else {
            const message = status.error || 'Installation failed';
            showToast(message, 'error');
            console.error('frida install log:\n' + (status.log || ''));
            if (status.diagnostics) console.error('frida diagnostics:', status.diagnostics);
        }
        return;
    }
    showToast('Frida installation is taking unusually long - check the terminal output', 'error');
}

async function installFridaFromFile() {
    try {
        const response = await fetch('/api/frida/pick-server', { method: 'POST' });
        const data = await response.json();
        if (!data.success || !data.path) {
            showToast(data.error || 'No file selected', 'error');
            return;
        }
        await installFrida(data.path);
    } catch (error) {
        showToast('Could not open the file picker', 'error');
    }
}

function applyAntidetect(name) {
    if (busyActions.has(name)) return;
    busyActions.set(name, 'spoofing');
    renderDevices();
    showToast(`Applying spoof to ${name}…`, 'info');

    // Spoof runs in a background thread on the server; the HTTP response
    // returns immediately and we listen for the spoof_done socket event.
    fetch(`/api/devices/${encodeURIComponent(name)}/apply-antidetect`, {
        method: 'POST'
    }).then(r => r.json()).then(data => {
        if (!data.success) {
            showToast(data.error || data.message || 'Failed to start spoofing', 'error');
            busyActions.delete(name);
            renderDevices();
        }
        // else: wait for spoof_done socket event
    }).catch(err => {
        showToast('Failed to start spoofing: ' + err, 'error');
        busyActions.delete(name);
        renderDevices();
    });
}

// Listen for spoof completion via socket
socket.on('spoof_done', (data) => {
    const name = data.name;
    busyActions.delete(name);
    if (data.success) {
        const report = data.spoof_report || {};
        const failed = report.failed || [];
        const verifiedCount = Object.keys(report.verified || {}).length;
        const totalCount = verifiedCount + failed.length;
        showToast(
            failed.length
                ? `Spoof applied to ${name} (${verifiedCount}/${totalCount} props; ${failed.length} failed)`
                : `Spoof applied to ${name} (${verifiedCount} props verified)`,
            failed.length ? 'warning' : 'success'
        );
    } else {
        showToast('Spoof failed on ' + name + ': ' + (data.error || 'unknown error'), 'error');
    }
    loadDevices();
});
socket.on('state_changed', (data) => {
    if (data && data.name) loadDevices();
});

async function restoreDeviceState(name) {
    if (busyActions.has(name)) return;
    busyActions.set(name, 'restoring');
    renderDevices();
    showToast(`Restoring saved spoofing + hooks for ${name}…`, 'info');

    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/restore`, {
            method: 'POST'
        });
        const data = await response.json();
        if (data.success) {
            showToast(data.message || `Restored ${name}`, 'success');
        } else {
            showToast(data.message || data.error || `Could not restore ${name}`, 'warning');
        }
        await loadDevices();
        await refreshStatus();
    } catch (error) {
        showToast('Restore failed', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

async function recoverDevice(name) {
    // Unattended self-heal: re-apply whatever this device asked to keep and
    // re-check the radio gate. Failures must be readable, never silent.
    if (busyActions.has(name)) return;
    busyActions.set(name, 'recovering');
    renderDevices();
    showToast(`Recovering spoof + hooks for ${name}…`, 'info');
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/autorecover`, {
            method: 'POST'
        });
        const data = await response.json();
        if (data.success) {
            const parts = [];
            if (data.spoofed) parts.push('spoof verified');
            if (data.hooks) parts.push('hooks attached');
            showToast(data.message || (parts.length
                ? `${name}: ${parts.join(', ')}`
                : `${name} already up to date`), 'success');
        } else {
            showToast(data.message || data.error || `Could not recover ${name}`, 'warning');
        }
        await loadDevices();
        await refreshStatus();
    } catch (error) {
        showToast('Recovery failed', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

async function setAirplane(name, enable) {
    try {
        // `enable` comes from a data attribute, so it is the STRING "on"/"off"/
        // "auto" - "off" is truthy, so it must be parsed, not coerced.
        const body = enable === 'auto'
            ? { auto: true }
            : { enable: enable === true || enable === 'on' || enable === 'true' || enable === 1 };
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/airplane`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await response.json();
        showToast(data.message || data.error || 'Airplane mode updated',
                  data.success ? 'success' : 'error');
        await loadDevices();
        if (document.getElementById('detailsModal').classList.contains('active')) {
            await showDeviceDetails(name);
        }
    } catch (error) {
        showToast('Could not change airplane mode', 'error');
    }
}

async function setRestoreIntent(name, { spoof, hooks }) {
    try {
        const body = {};
        if (spoof !== undefined) body.spoof = spoof;
        if (hooks !== undefined) body.hooks = hooks;
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/restore-intent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await response.json();
        showToast(data.message || data.error || 'Saved', data.success ? 'success' : 'error');
        await loadDevices();
        return data.success;
    } catch (error) {
        showToast('Could not save the restore setting', 'error');
        return false;
    }
}

function applyFridaHooks(name) {
    if (busyActions.has(name)) return;
    busyActions.set(name, 'hooking');
    renderDevices();
    showToast(`Starting Frida hooks on ${name}…`, 'info');

    // Hooks run in a background thread; HTTP returns immediately and we
    // listen for hooks_done socket event.
    fetch(`/api/devices/${encodeURIComponent(name)}/apply-frida-hooks`, {
        method: 'POST'
    }).then(r => r.json()).then(data => {
        if (!data.success) {
            showToast(data.error || data.message || 'Failed to start hooks', 'error');
            busyActions.delete(name);
            renderDevices();
        }
        // else: wait for hooks_done socket event
    }).catch(err => {
        showToast('Failed to start hooks: ' + err, 'error');
        busyActions.delete(name);
        renderDevices();
    });
}

socket.on('hooks_done', (data) => {
    const name = data.name;
    busyActions.delete(name);
    renderDevices();  // repaint now: the button label is derived from busyActions
    if (data.success) {
        showToast(`Frida hooks active on ${name} — open apps to spoof`, 'success');
    } else {
        showToast('Hooks failed on ' + name + ': ' + (data.error || 'unknown error'), 'error');
    }
    checkFridaStatus();
    loadDevices();
});

// =========================================
// API FUNCTIONS
// =========================================

async function loadDevices() {
    try {
        const response = await fetch('/api/devices');
        devices = await response.json();
        // Sync busyActions from server-reported in-flight state - in BOTH
        // directions. Previously this only ever ADDED entries, so a device
        // seen mid-hook once stayed at "Hooking…" for the rest of the session
        // even after the server had finished and reported "✓ Hooks".
        for (const d of devices) {
            const busy = busyActions.get(d.name);
            if (d.hooks_in_flight && !busy) busyActions.set(d.name, 'hooking');
            if (d.spoof_in_flight && !busy) busyActions.set(d.name, 'spoofing');
            // The server is authoritative about work that has stopped. Only
            // clear the two server-tracked phases, never a local one-shot
            // action (launching/stopping/deleting) this tab started itself.
            if (!d.hooks_in_flight && busy === 'hooking') busyActions.delete(d.name);
            if (!d.spoof_in_flight && busy === 'spoofing') busyActions.delete(d.name);
        }
        // A device that no longer exists cannot still be busy.
        for (const name of [...busyActions.keys()]) {
            if (!devices.some(d => d.name === name)) busyActions.delete(name);
        }
        renderDevices();
        updateStats();
    } catch (error) {
        showToast('Failed to load devices', 'error');
    }
}

async function loadModels() {
    try {
        const response = await fetch('/api/models');
        models = await response.json();
        populateModelSelect();
    } catch (error) {
        console.error('Failed to load models:', error);
    }
}

function populateModelSelect() {
    const select = document.getElementById('phoneModel');
    select.innerHTML = '';

    for (const [brand, brandModels] of Object.entries(models)) {
        const group = document.createElement('optgroup');
        group.label = brand;

        brandModels.forEach(model => {
            const option = document.createElement('option');
            // The value is the exact profile name, never a fuzzy alias: the
            // backend resolves it 1:1, so "Pixel 8" can't become "Pixel 8 Pro".
            option.value = model.name;
            option.textContent = model.model
                ? `${model.name} (${model.model})`
                : model.name;
            option.dataset.modelCode = model.model || '';
            group.appendChild(option);
        });

        select.appendChild(group);
    }
}

async function loadCameraSources() {
    const hint = document.getElementById('webcamDiscovery');
    try {
        const response = await fetch('/api/cameras');
        if (!response.ok) throw new Error('Camera discovery request failed');
        const data = await response.json();
        const list = document.getElementById('cameraOptions');
        if (list) {
            for (const name of data.webcams || []) {
                if (Array.from(list.options).some(option => option.value === name)) continue;
                const option = document.createElement('option');
                option.value = name;
                option.label = `Host ${name}`;
                list.appendChild(option);
            }
        }
        if (hint) hint.textContent = data.webcams?.length
            ? `Detected by the Android emulator: ${data.webcams.join(', ')}. Restart after changing a running device.`
            : (data.webcam_error || 'No webcams detected.');
    } catch (error) {
        if (hint) hint.textContent = `Webcam detection unavailable: ${error.message}`;
    }
}

function useWebcamForBack() {
    document.getElementById('cameraBack').value = 'webcam0';
    document.getElementById('cameraFront').value = 'emulated';
    showToast('Back camera uses webcam0; front camera remains emulated', 'info');
}

function useWebcamForBoth() {
    document.getElementById('cameraFront').value = 'webcam0';
    document.getElementById('cameraBack').value = 'webcam0';
    showToast('Both cameras set to webcam0', 'info');
}

// Custom system images discovered in/imported into the SDK.
let customSystemImages = [];

async function loadSystemImages() {
    try {
        const res = await fetch('/api/system-images');
        const data = await res.json();
        customSystemImages = data.custom || [];

        const select = document.getElementById('imageVariant');
        if (!select) return;
        const previous = select.value;
        select.innerHTML = '';
        for (const b of (data.builtin || [])) {
            const option = document.createElement('option');
            option.value = b.variant;
            option.textContent = b.label;
            select.appendChild(option);
        }
        if (customSystemImages.length) {
            const divider = document.createElement('option');
            divider.disabled = true;
            divider.textContent = '── images found in the SDK ──';
            select.appendChild(divider);
            for (const c of customSystemImages) {
                const option = document.createElement('option');
                option.value = 'pkg:' + c.package;
                option.textContent = 'Custom: ' + c.label + (c.rootable ? '' : ' (no root)');
                select.appendChild(option);
            }
        }
        if ([...select.options].some(o => o.value === previous)) select.value = previous;
        updateImageVariantHint();
    } catch (e) {
        customSystemImages = [];
    }
}

function selectedCustomImage() {
    const select = document.getElementById('imageVariant');
    if (select && select.value.startsWith('pkg:')) {
        return customSystemImages.find(c => 'pkg:' + c.package === select.value) || null;
    }
    return null;
}

function updateImageVariantHint() {
    const select = document.getElementById('imageVariant');
    const hint = document.getElementById('imageVariantHint');
    if (!select || !hint) return;
    const autoRoot = document.getElementById('autoRoot');
    const autoRootHint = document.getElementById('autoRootHint');
    const versionSelect = document.getElementById('androidVersion');

    const custom = selectedCustomImage();
    if (custom) {
        if (custom.android_version && versionSelect &&
                [...versionSelect.options].some(o => o.value === custom.android_version)) {
            versionSelect.value = custom.android_version;
        }
        hint.innerHTML = 'Custom image: <code>' + escapeHtml(custom.package) + '</code> — the Android ' +
            'version follows this selection' + (custom.rootable ? '.' :
                '; <strong>⚠ no root</strong> (playstore tag).');
        if (autoRoot) {
            autoRoot.disabled = !custom.rootable;
            autoRoot.checked = custom.rootable ? autoRootDefault : false;
        }
        if (autoRootHint) {
            autoRootHint.innerHTML = custom.rootable
                ? 'Runs <code>adb root</code> as soon as the device boots.'
                : '⚠ This image tag refuses <code>adb root</code>.';
        }
    } else if (select.value === 'google_apis_playstore') {
        hint.innerHTML = '<strong>⚠ No root:</strong> frida-server and property spoofing ' +
            'will <em>not</em> work on this device. Pick "Google APIs" if you need Frida.';
        if (autoRoot) {
            autoRoot.checked = false;
            autoRoot.disabled = true;
        }
        if (autoRootHint) {
            autoRootHint.innerHTML = '⚠ Play Store images refuse <code>adb root</code> — ' +
                'automatic rooting is disabled for this image.';
        }
    } else {
        hint.innerHTML = 'Frida and property spoofing need <code>adb root</code>, which only ' +
            'the Google APIs (userdebug) image allows.';
        if (autoRoot) {
            autoRoot.disabled = false;
            autoRoot.checked = autoRootDefault;
        }
        if (autoRootHint) {
            autoRootHint.innerHTML = 'Runs <code>adb root</code> as soon as the device boots, ' +
                'so Frida hooks and property spoofing work without any manual step.';
        }
    }
}

async function loadAdbStatus() {
    const hint = document.getElementById('adbStatusHint');
    const log = document.getElementById('adbRepairLog');
    try {
        const response = await fetch('/api/adb/status');
        const data = await response.json();
        const version = (data.version || 'unknown').split('\n')[0];
        if (hint) hint.textContent = `adb: ${data.path} — ${version}`;
        if (log) log.textContent = data.listing || '';
    } catch (error) {
        if (hint) hint.textContent = 'Could not read adb status';
    }
}

async function runDoctor() {
    const btn = document.getElementById('doctorBtn');
    const box = document.getElementById('doctorResults');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    box.innerHTML = '';
    try {
        const response = await fetch('/api/doctor');
        const data = await response.json();
        const icons = { ok: '✅', info: 'ℹ️', warn: '⚠️', error: '❌' };
        box.innerHTML = (data.checks || []).map(c => `
            <div class="doctor-row doctor-${escapeAttr(c.severity)}">
                <div class="doctor-title">${icons[c.severity] || ''} <strong>${escapeHtml(c.title)}</strong></div>
                <div class="doctor-detail">${escapeHtml(c.detail || '')}</div>
                ${c.fix ? `<div class="doctor-fix">→ ${escapeHtml(c.fix)}</div>` : ''}
            </div>`).join('');
        if (data.worst === 'error') {
            showToast('Health check found errors — see the Health check section', 'error');
        } else if (data.worst === 'warn') {
            showToast('Health check has warnings — see the Health check section', 'warning');
        } else {
            showToast('All health checks pass ✓', 'success');
        }
    } catch (error) {
        showToast('Health check failed to run', 'error');
    }
    btn.disabled = false;
    btn.textContent = 'Run doctor';
}

async function repairAdb() {
    const button = document.getElementById('repairAdbBtn');
    const log = document.getElementById('adbRepairLog');
    if (button) { button.disabled = true; button.textContent = 'Repairing…'; }
    if (log) log.textContent = 'Reconnecting…';
    try {
        const response = await fetch('/api/adb/repair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Async stop: answer immediately with "stopping", then poll. The
            // card can then show the real teardown instead of freezing.
            body: JSON.stringify({ wait: false })
        });
        const data = await response.json();
        if (log) log.textContent = (data.devices || '') + '\n' + (data.detail || '');
        if (data.success) {
            showToast(`ADB connected to ${data.serial}`, 'success');
        } else {
            showToast(data.detail || `ADB could not recover the device (state: ${data.state})`, 'error');
        }
        await refreshStatus();
    } catch (error) {
        showToast('ADB repair failed: ' + error, 'error');
    } finally {
        if (button) { button.disabled = false; button.textContent = 'Repair ADB'; }
    }
}

async function createDevice() {
    const name = document.getElementById('deviceName').value.trim();
    const model = document.getElementById('phoneModel').value;
    const android = document.getElementById('androidVersion').value;
    const proxy = document.getElementById('proxyAddress').value.trim();
    const cameraFront = document.getElementById('cameraFront').value.trim();
    const cameraBack = document.getElementById('cameraBack').value.trim();
    const imageVariantEl = document.getElementById('imageVariant');
    const selectedImage = imageVariantEl ? imageVariantEl.value : undefined;
    const customImage = selectedImage && selectedImage.startsWith('pkg:')
        ? selectedImage.slice(4) : undefined;
    const imageVariant = customImage ? undefined : selectedImage;
    const autoRootEl = document.getElementById('autoRoot');
    const autoRoot = autoRootEl ? autoRootEl.checked : undefined;
    const submitBtn = document.getElementById('createDeviceSubmitBtn');

    if (!model) {
        showToast('Please select a phone model', 'error');
        return;
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Creating…';
    }

    try {
        const response = await fetch('/api/devices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: name || undefined,
                model: model,
                android_version: android,
                proxy: proxy || undefined,
                camera_front: cameraFront || undefined,
                camera_back: cameraBack || undefined,
                image_variant: imageVariant || undefined,
                custom_image: customImage || undefined,
                auto_root: autoRoot
            })
        });

        const data = await response.json();

        if (data.success) {
            const resolved = data.model || (data.device && data.device.model);
            showToast(`Device created: ${resolved || 'ok'}`, 'success');
            if (data.model_note) {
                showToast(data.model_note, 'info');
            }
            if (data.warning) {
                showToast(data.warning, 'warning');
            }
            if (data.camera_warning) {
                showToast(data.camera_warning, 'warning');
            }
            hideCreateDialog();
            await loadDevices();

            // Clear form (cameras go back to the saved defaults)
            document.getElementById('deviceName').value = '';
            document.getElementById('proxyAddress').value = '';
            document.getElementById('cameraFront').value = cameraDefaults.front || 'emulated';
            document.getElementById('cameraBack').value = cameraDefaults.back || 'virtualscene';
        } else {
            showToast(data.error || 'Failed to create device', 'error');
        }
    } catch (error) {
        showToast('Failed to create device', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Create Device';
        }
    }
}

async function launchDevice(name, { retried = false } = {}) {
    if (busyActions.has(name)) {
        showToast(`${name} is already ${busyActions.get(name)} — hang on.`, 'info');
        return;
    }
    const current = devices.find(d => d.name === name);
    if (current && (current.running || current.starting)) {
        // Never swallow the click: say what the card is showing.
        showToast(
            current.starting
                ? `${name} is still starting — wait for it to finish booting.`
                : `${name} is already running.`,
            'info'
        );
        return;
    }
    busyActions.set(name, 'launching');
    renderDevices();

    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/launch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ frida: true })
        });

        const data = await response.json();

        if (!data.success) {
            // e.g. "Device already running" because adb still lists a dead
            // emulator: show the reason and offer the fix instead of nothing.
            const message = data.error || 'Failed to launch device';
            showToast(message, 'error');
            await refreshStatus();
            return;
        }

        if (/already in progress/i.test(data.message || '')) {
            // The server refused to start a second chain. If the device is
            // really not running, that state is stale: re-ask once (the
            // server clears a chain that has no thread behind it) and, if it
            // still refuses, say so instead of pretending to launch.
            const alreadyRunning = await deviceIsRunning(name);
            if (!alreadyRunning && !retried) {
                busyActions.delete(name);
                renderDevices();
                await new Promise(r => setTimeout(r, 600));
                return launchDevice(name, { retried: true });
            }
            if (!alreadyRunning) {
                showToast(
                    `${name} didn't start: the server still thinks a launch is in ` +
                    `progress. Open Details → Diagnose, then stop the device and try again.`,
                    'error'
                );
                return;
            }
            // Otherwise it is already up - just follow it.
        }

        showToast(`Launching ${name}… waiting for boot & spoofing`, 'info');
        await loadDevices();
        pollLaunchStatus(name, 0);
    } catch (error) {
        showToast('Failed to launch device', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

// Ask the server whether this device's emulator is actually up right now.
async function deviceIsRunning(name) {
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/status`);
        const status = await response.json();
        return Boolean(status.running);
    } catch (error) {
        return false;
    }
}

// Poll the async launch state so the UI can report boot progress and the
// real emulator error instead of hanging on the launch request.
async function pollLaunchStatus(name, attempt) {
    const maxAttempts = 90;  // ~3 minutes at 2s intervals
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/status`);
        const status = await response.json();
        const chainState = status.launch_state || status.state;

        if (chainState === 'error') {
            console.error('Emulator log tail:\n' + (status.log_tail || ''));
            // The toast gets the *reason*, not a generic follow-up: "open
            // Details for the log tail" is useless when the toast already
            // says what went wrong.
            const raw = String(status.error || 'Unknown error');
            const firstLine = raw.split('\n').map(l => l.trim()).filter(Boolean)[0] || raw;
            showToast(`Launch failed: ${firstLine}`, 'error');
            loadDevices();
            return;
        }

        if (chainState === 'running') {
            if (status.hooks_in_flight && attempt < maxAttempts) {
                // Keep refreshing until the background Frida hook thread finishes
                loadDevices();
                setTimeout(() => pollLaunchStatus(name, attempt + 1), 2000);
                return;
            }
            if (status.hooks_applied === false && status.hooks_error) {
                showToast(`${name} is running (${status.serial || 'emulator'}), hooks warning: ${status.hooks_error}`, 'warning');
            } else {
                showToast(`${name} is running (${status.serial || 'emulator'})`, 'success');
            }
            refreshStatus();
            return;
        }

        if (attempt < maxAttempts) {
            setTimeout(() => pollLaunchStatus(name, attempt + 1), 2000);
        } else {
            showToast(`${name} is still booting — check Details if it never appears`, 'warning');
            loadDevices();
        }
    } catch (error) {
        if (attempt < maxAttempts) {
            setTimeout(() => pollLaunchStatus(name, attempt + 1), 2000);
        }
    }
}

async function stopDevice(name) {
    if (busyActions.has(name)) return;
    busyActions.set(name, 'stopping');
    // Flip the card to "Stopping…" *immediately*: the request now returns as
    // soon as the teardown is accepted, and the real stop takes a few seconds
    // (emu kill, sweep for a lingering VM, free the ports).
    const local = devices.find(d => d.name === name);
    if (local) { local.stopping = true; local.stop_started_at = Date.now() / 1000; }
    renderDevices();
    startStopTicker();

    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });

        const data = await response.json();

        if (data.success) {
            // "Stopping…" stays on screen until the polls prove the emulator
            // is really gone - that is the whole point of the state.
            await waitUntilStopped(name);
            showToast(`Stopped ${name}`, 'success');
        } else {
            // A lingering emulator must not look like nothing happened: the
            // error is actionable and Kill device usually fixes it.
            const message = data.error || data.message || 'Failed to stop device';
            showToast(message, 'error');
            if (confirm(`${message}\n\nForce kill the emulator process tree and free its ports?`)) {
                await killDevice(name, { confirmed: true });
            }
        }
    } catch (error) {
        showToast('Failed to stop device', 'error');
    } finally {
        if (local) local.stopping = false;
        busyActions.delete(name);
        await refreshStatus();
        renderDevices();
    }
}

// Wait for the server to report the emulator gone, keeping "Stopping…" on the
// card, and fall back to offering Kill device instead of hanging forever.
async function waitUntilStopped(name, { attempts = 80, delay = 500 } = {}) {
    for (let i = 0; i < attempts; i++) {
        await new Promise(r => setTimeout(r, delay));
        await loadDevices();
        const current = devices.find(d => d.name === name);
        if (!current) return true;
        if (!current.running && !current.stopping) {
            return true;
        }
        if (!current.stopping && current.running) {
            // The teardown ended but the emulator is still up.
            const message = `${name} is still running after the stop.`;
            showToast(message, 'error');
            if (confirm(`${message}\n\nKill the emulator process tree now?`)) {
                await killDevice(name, { confirmed: true });
            }
            return false;
        }
    }
    showToast(
        `${name} is taking unusually long to stop — use Kill device to force it.`,
        'warning'
    );
    return false;
}

// Explicit "Kill device": forced teardown of whatever this device left behind.
async function killDevice(name, { confirmed = false } = {}) {
    if (busyActions.has(name)) return;
    if (!confirmed) {
        const ok = confirm(
            `Kill the emulator for "${name}"?\n\n` +
            `This force-kills its process tree and frees its ports. ` +
            `Only this device's emulator is touched.`
        );
        if (!ok) return;
    }
    busyActions.set(name, 'killing');
    renderDevices();
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/kill`, {
            method: 'POST'
        });
        const data = await response.json();
        if (data.success) {
            showToast(data.note || `Killed ${name}`, 'success');
        } else {
            showToast(
                data.error || data.note || 'Kill failed — see Details for the port holder',
                'error'
            );
        }
    } catch (error) {
        showToast('Kill failed', 'error');
    } finally {
        busyActions.delete(name);
        await refreshStatus();
        renderDevices();
    }
}

// "Stopping… 3s" - a number that moves proves the card is not frozen.
let stopTicker = null;
function startStopTicker() {
    if (stopTicker) return;
    const paint = () => {
        const anyStopping = devices.some(d => d.stopping || busyActions.get(d.name) === 'stopping');
        if (!anyStopping) {
            clearInterval(stopTicker);
            stopTicker = null;
            return;
        }
        document.querySelectorAll('[data-stop-started]').forEach(el => {
            const started = Number(el.dataset.stopStarted);
            if (!started) return;
            const secs = Math.max(0, Math.round(Date.now() / 1000 - started));
            el.textContent = ` ${secs}s`;
        });
    };
    stopTicker = setInterval(paint, 500);
    paint();
}

async function confirmDeviceStopped(name, { attempts = 6, delay = 700 } = {}) {
    for (let i = 0; i < attempts; i++) {
        const running = await deviceIsRunning(name);
        if (!running) {
            if (i > 0) {
                showToast(`${name} is fully stopped.`, 'success');
                refreshStatus();
            }
            return true;
        }
        if (i === attempts - 1) {
            // Still up: say it plainly and leave the user a one-click retry
            // rather than a card that claims the device is stopped.
            showToast(
                `${name} is still running after the stop — click Stop again or ` +
                `run \`python main.py doctor\` to see which process holds it.`,
                'warning'
            );
            refreshStatus();
            return false;
        }
        await new Promise(r => setTimeout(r, delay));
    }
    return false;
}

async function forceStopDevice(name) {
    busyActions.set(name, 'stopping');
    renderDevices();
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: true })
        });
        const data = await response.json();
        const ok = data.success && data.still_running !== true;
        showToast(
            ok ? `Force-stopped ${name}` : (data.message || data.error || 'Force stop failed'),
            ok ? 'success' : 'error'
        );
        await refreshStatus();
    } catch (error) {
        showToast('Force stop failed', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

async function deleteDevice(name) {
    if (busyActions.has(name)) return;
    if (!confirm(`Delete device "${name}" and its AVD? This cannot be undone.`)) {
        return;
    }

    busyActions.set(name, 'deleting');
    renderDevices();

    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}`, {
            method: 'DELETE'
        });

        const data = await response.json();

        if (data.success) {
            showToast(data.avd_removed === false
                ? `Deleted ${name} — its AVD was already gone`
                : `Deleted ${name} and its AVD`, 'success');
            await refreshStatus();
        } else {
            showToast(data.error || 'Failed to delete device', 'error');
        }
    } catch (error) {
        showToast('Failed to delete device', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

function renderCopyItem(label, value, smallMono = false) {
    const val = value || 'N/A';
    const canCopy = val !== 'N/A';
    return `
        <div class="details-item">
            <div class="details-item-head">
                <div class="details-label">${escapeHtml(label)}</div>
                ${canCopy ? `<button type="button" class="copy-btn" data-copy-value="${escapeAttr(val)}" data-copy-label="${escapeAttr(label)}" title="Copy ${escapeAttr(label)}">Copy</button>` : ''}
            </div>
            <div class="details-value${smallMono ? ' small-mono' : ''}">${escapeHtml(val)}</div>
        </div>
    `;
}

// What the spoofed phone reports for its own hardware. The values come from the
// selected model (profiles/hardware_specs.py), not from the emulator, so this
// is what Settings -> About / Storage / CPU will show once spoofing is applied.
function specsBlock(device) {
    const specs = device.hardware_specs || {};
    if (!specs || !specs.matched_model && !specs.soc) return '';
    const gb = (mb) => (mb ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : '—');
    const rows = [
        ['RAM', gb(specs.ram_reported_mb)],
        ['Storage', gb(specs.storage_reported_mb)],
        ['Chipset', specs.soc || '—'],
        ['CPU', specs.cpu_cores ? `${specs.cpu_cores} cores · ${specs.cpu_arch || ''}`.trim() : '—'],
        ['Process', specs.cpu_fabrication || '—'],
        ['GPU', specs.gpu || '—'],
        ['ABIs', (specs.abi || []).join(', ') || '—'],
        ['Screen', specs.screen
            ? `${specs.screen.width}×${specs.screen.height} · ${specs.screen.dpi} dpi`
            : '—'],
        ['Line', device.phone_number
            ? `${device.phone_number}${device.sim_carrier ? ` · ${device.sim_carrier}` : ''}`
            : '—'],
    ];
    const notes = (specs.notes || []).filter(Boolean);
    return `
        <div class="details-section-heading">
            <h5>Reported Phone Specs</h5>
        </div>
        <div class="specs-grid">
            ${rows.map(([label, value]) => `
                <div class="specs-row">
                    <span class="specs-key">${escapeHtml(label)}</span>
                    <span class="specs-value">${escapeHtml(String(value))}</span>
                </div>
            `).join('')}
        </div>
        ${notes.length ? `<small class="hint specs-note">${notes.map(escapeHtml).join('<br>')}</small>` : ''}
        <small class="hint">
            These are the values the phone reports while spoofing is applied - not the
            emulator's own RAM, storage or renderer.
        </small>
    `;
}

async function showDeviceDetails(name) {
    try {
        const device = devices.find(d => d.name === name);
        if (!device) {
            showToast('Device not found', 'error');
            return;
        }
        const identityResponse = await fetch(`/api/device/${encodeURIComponent(name)}/identity`);
        const identity = await identityResponse.json();

        let runtime = null;
        try {
            const statusResponse = await fetch(`/api/devices/${encodeURIComponent(name)}/status`);
            runtime = await statusResponse.json();
        } catch (e) {
            runtime = null;
        }

        const modal = document.getElementById('detailsModal');
        const content = document.getElementById('deviceDetails');

        // Pipeline summary cells
        const rootCell = device.rootable === false
            ? { cls: 'danger', text: 'Unavailable (Play Store)' }
            : (device.rooted === true
                ? { cls: 'ok', text: 'Active (uid=0)' }
                : (device.rooted === false && device.root_error
                    ? { cls: 'danger', text: 'Failed' }
                    : (device.auto_root !== false
                        ? { cls: '', text: 'Auto on launch' }
                        : { cls: '', text: 'Disabled' })));

        const report = device.spoof_report;
        const verifiedCount = report ? Object.keys(report.verified || {}).length : 0;
        const failedCount = report ? (report.failed || []).length : 0;
        const totalProps = verifiedCount + failedCount;
        const spoofCell = device.running && device.runtime_stale
            ? { cls: 'warn', text: 'Lost on restart' }
            : (report
                ? (failedCount === 0 && totalProps > 0
                    ? { cls: 'ok', text: `${verifiedCount}/${totalProps} verified` }
                    : { cls: 'warn', text: `${verifiedCount}/${totalProps} verified` })
                : (device.running ? { cls: 'warn', text: 'Not verified' } : { cls: '', text: 'Idle' }));

        const hooksCell = device.running
            ? (device.runtime_stale
                ? { cls: 'warn', text: 'Lost on restart' }
                : (device.hooks_applied === true
                    ? { cls: 'ok', text: 'Active' }
                    : (device.hooks_error ? { cls: 'warn', text: 'Failed' } : { cls: '', text: 'Not injected' })))
            : { cls: '', text: 'Idle' };

        const serialText = (runtime && runtime.serial) || device.serial || 'Not running';
        const statusCls = device.starting ? 'starting' : (device.running ? 'running' : 'stopped');
        const statusLabel = device.starting ? 'Starting…' : (device.running ? 'Running' : 'Stopped');

        content.innerHTML = `
            <div class="details-hero">
                <div>
                    <h4>${escapeHtml(device.name)}</h4>
                    <div class="details-sub">
                        ${escapeHtml(device.model)} • Android ${escapeHtml(device.android_version)} • ${escapeHtml(device.brand)}
                    </div>
                    <div class="details-sub" style="margin-top:0.35rem;">
                        Image: <code>${escapeHtml(device.image || 'n/a')}</code>
                    </div>
                </div>
                <div class="device-status ${statusCls}">
                    <span class="status-dot"></span>
                    ${statusLabel}
                </div>
            </div>

            <div class="pipeline-strip">
                <div class="pipeline-cell ${rootCell.cls}">
                    <div class="pipeline-label">ADB Root</div>
                    <div class="pipeline-value">${escapeHtml(rootCell.text)}</div>
                </div>
                <div class="pipeline-cell ${spoofCell.cls}">
                    <div class="pipeline-label">Hardware Spoof</div>
                    <div class="pipeline-value">${escapeHtml(spoofCell.text)}</div>
                </div>
                <div class="pipeline-cell ${hooksCell.cls}">
                    <div class="pipeline-label">Frida Hooks</div>
                    <div class="pipeline-value">${escapeHtml(hooksCell.text)}</div>
                </div>
                <div class="pipeline-cell ${device.running ? 'ok' : ''}">
                    <div class="pipeline-label">Radios</div>
                    <div class="pipeline-value">${escapeHtml(
                        device.running
                            ? (device.airplane_mode === true
                                ? '✈ Airplane'
                                : (device.airplane_mode === false ? 'Online' : '—'))
                            : 'Idle')}</div>
                </div>
                <div class="pipeline-cell ${device.running ? 'ok' : ''}">
                    <div class="pipeline-label">ADB Serial</div>
                    <div class="pipeline-value" style="font-family:var(--font-mono);font-size:0.78rem;">${escapeHtml(serialText)}</div>
                </div>
            </div>

            ${device.airplane_error ? `
                <div class="details-alert">
                    <div class="details-alert-title">Airplane mode could not be changed</div>
                    <pre>${escapeHtml(device.airplane_error)}</pre>
                </div>
            ` : ''}

            ${device.running && device.runtime_stale ? `
                <div class="details-alert">
                    <div class="details-alert-title">Spoofing/hooks lost on restart</div>
                    <pre>${escapeHtml(device.runtime_stale_reason || 'The emulator restarted, so the RAM-only property spoof and frida-server are gone.')}</pre>
                    <div class="inline-action-row" style="margin-top:0.5rem;">
                        <button class="btn btn-success btn-sm" data-action="restore" data-device="${escapeAttr(device.name)}">
                            ↻ Restore spoofing + hooks
                        </button>
                    </div>
                </div>
            ` : ''}

            ${specsBlock(device)}

            <div class="details-section-heading">
                <h5>Keep Applied After Restart</h5>
            </div>
            <div class="inline-action-row">
                <label class="checkbox-label" title="Re-apply the identity spoof automatically after a reboot or app restart">
                    <input type="checkbox" ${device.auto_spoof !== false ? 'checked' : ''}
                           onchange="setRestoreIntent('${escapeAttr(device.name)}', { spoof: this.checked })">
                    <span>Spoofing</span>
                </label>
                <label class="checkbox-label" title="Re-attach the Frida anti-detect hooks automatically after a reboot or app restart">
                    <input type="checkbox" ${device.auto_hooks !== false ? 'checked' : ''}
                           onchange="setRestoreIntent('${escapeAttr(device.name)}', { hooks: this.checked })">
                    <span>Frida hooks</span>
                </label>
                <button class="btn btn-secondary btn-sm" data-action="restore" data-device="${escapeAttr(device.name)}"
                        ${device.running ? '' : 'disabled'} title="Apply them now">
                    Apply now
                </button>
                <button class="btn btn-primary btn-sm" data-action="recover" data-device="${escapeAttr(device.name)}"
                        ${device.running ? '' : 'disabled'}
                        title="Re-apply the spoof + hooks and re-check the radios in one unattended pass">
                    ↻ Recover now
                </button>
            </div>
            <small class="hint">
                ${device.spoof_applied_at ? `Spoof applied ${escapeHtml(device.spoof_applied_at.slice(0, 19).replace('T', ' '))}. ` : ''}
                ${device.hooks_applied_at ? `Hooks applied ${escapeHtml(device.hooks_applied_at.slice(0, 19).replace('T', ' '))}. ` : ''}
                The property spoof lives in RAM and frida-server is a process, so a reboot clears both —
                with these on, the app re-applies them automatically (on launch and when the dashboard starts).
            </small>

            ${device.rooted === true ? `
                <small class="hint" style="margin-top:0;margin-bottom:0.65rem;">
                    Root-checker apps stay clean on purpose: no <code>su</code> binary is installed, while ADB &amp; Frida run as <code>uid=0</code>${device.rooted_at ? ` (since ${escapeHtml(device.rooted_at.slice(0, 19).replace('T', ' '))})` : ''}.
                </small>
            ` : ''}

            ${device.rooted === false && device.root_error ? `
                <div class="details-alert danger">
                    <div class="details-alert-title">Root Error</div>
                    <pre>${escapeHtml(device.root_error)}</pre>
                </div>
            ` : ''}

            ${device.launch_error ? `
                <div class="details-alert danger">
                    <div class="details-alert-title">Last Launch Error</div>
                    <pre>${escapeHtml(device.launch_error)}</pre>
                </div>
            ` : ''}

            ${device.stop_error ? `
                <div class="details-alert danger">
                    <div class="details-alert-title">Last Stop Problem</div>
                    <pre>${escapeHtml(device.stop_error)}</pre>
                    <small class="hint">Stop could not prove the emulator was gone. Run
                        <code>python main.py doctor</code> for the exact process holding
                        this device's ports, then stop it again.</small>
                </div>
            ` : ''}

            ${device.spoof_error ? `
                <div class="details-alert">
                    <div class="details-alert-title">Spoofing Warning</div>
                    <pre>${escapeHtml(device.spoof_error)}</pre>
                </div>
            ` : ''}

            ${device.hooks_error ? `
                <div class="details-alert">
                    <div class="details-alert-title">Frida Hooks Warning</div>
                    <pre>${escapeHtml(device.hooks_error)}</pre>
                    <p class="details-alert-note">
                        The spoof itself is unaffected — but a failed hook attempt can leave
                        Frida's spawn gate armed, which freezes every app you open (Android
                        Settings is usually the first casualty). Check the app before blaming
                        the props:
                    </p>
                    <button class="btn btn-sm" data-check-settings="${escapeAttr(device.name)}">Check &amp; fix Settings</button>
                </div>
            ` : ''}

            ${report ? `
                <details class="spoof-disclosure" ${failedCount > 0 ? 'open' : ''}>
                    <summary>
                        <span>Spoof Verification Report — <strong>${verifiedCount}/${totalProps}</strong> verified</span>
                        <span style="color:var(--text-muted);font-weight:400;font-size:0.76rem;">${escapeHtml(report.method || 'unknown')}</span>
                    </summary>
                    <div class="spoof-prop-list">
                        ${(report.failed || []).map(k =>
                            `<div class="spoof-prop-fail">✗ <code>${escapeHtml(k)}</code> (stayed default)</div>`).join('')}
                        ${Object.entries(report.verified || {}).map(([k, v]) =>
                            `<div class="spoof-prop-ok">✓ <code>${escapeHtml(k)}</code> = ${escapeHtml(v)}</div>`).join('')}
                    </div>
                </details>
            ` : ''}

            <div class="details-section-heading">
                <h5>Spoofed Device Identity</h5>
                <button type="button" class="copy-btn" data-regen-identity="${escapeAttr(device.name)}" title="Generate fresh unique IMEI, Android ID, serial, MAC, and build identifiers">↻ New identity</button>
            </div>
            <div class="details-grid">
                ${renderCopyItem('IMEI', identity.imei)}
                ${renderCopyItem('Serial Number', identity.serial)}
                ${renderCopyItem('Android ID', identity.android_id)}
                ${renderCopyItem('MAC Address', identity.mac_address)}
                ${renderCopyItem('Build Fingerprint', identity.fingerprint, true)}
                ${renderCopyItem('Carrier', identity.operator)}
                ${renderCopyItem('GPU', [identity.gl_vendor, identity.gl_renderer].filter(Boolean).join(' '))}
                ${renderCopyItem('GL Version', identity.gl_version)}
            </div>
            ${(() => {
                // The GPU must answer every query from ONE chip: renderer,
                // vendor, EGL vendor, driver version, extensions and limits.
                const limits = identity.gl_limits || {};
                const exts = (identity.gl_extensions || '').split(' ').filter(Boolean);
                if (!identity.gl_renderer) return '';
                return `
                <div class="gpu-facts">
                    <div class="gpu-fact"><span>EGL vendor</span><b>${escapeHtml(identity.egl_vendor || identity.gl_vendor || '—')}</b></div>
                    <div class="gpu-fact"><span>Max texture</span><b>${limits.max_texture_size || '—'}</b></div>
                    <div class="gpu-fact"><span>Max viewport</span><b>${(limits.max_viewport_dims || []).join('×') || '—'}</b></div>
                    <div class="gpu-fact"><span>GLSL</span><b>${escapeHtml((limits.glsl_version || '—').replace('OpenGL ES GLSL ES ', 'ES '))}</b></div>
                    <div class="gpu-fact"><span>Extensions</span><b>${exts.length || 0}</b></div>
                    <div class="gpu-fact"><span>Hooked in</span><b>app + WebGL/GPU process</b></div>
                    <div class="gpu-fact"><span>Emulator renderer</span><b>${escapeHtml(device.gpu_mode || 'swiftshader_indirect')}</b></div>
                </div>
                <small class="hint">
                    Reported by the Frida GLES20/EGL14/native <code>glGetString</code> hooks from one chip, so
                    vendor, renderer, driver version, extension list and GL limits can't contradict each other.
                    <code>ro.hardware.egl</code> is deliberately left alone — changing it makes RenderThread
                    load a missing driver and crashes apps. The emulator itself renders with
                    <code>${escapeHtml(device.gpu_mode || 'swiftshader_indirect')}</code>, never host-GL
                    passthrough, so your desktop card never reaches the guest.
                </small>`;
            })()}

            ${device.running ? `
                <div class="details-section-heading">
                    <h5>Inject Hooks Into Any App</h5>
                </div>
                <div class="inline-action-row">
                    <input type="text" id="detailsHookPackage" placeholder="e.g. com.zhiliaoapp.musically or com.example.app" style="flex:1;">
                    <button type="button" class="btn btn-small btn-warning" data-hook-package="${escapeAttr(device.name)}">
                        Inject hooks
                    </button>
                </div>
                <small class="hint">
                    Launches/attaches cleanly without touching zygote64 and injects all anti-detect + SafetyNet + native hooks.
                    The browser's <strong>WebGL/GPU process</strong> is hooked too (that process is where a fingerprint
                    reads the <code>gpu:</code> vendor/renderer, e.g. Chrome's <code>:privileged_process0</code>) —
                    if the app had not rendered a page yet, inject again after it has.
                </small>
            ` : ''}

            <div class="details-section-heading">
                <h5>Network Proxy</h5>
            </div>
            <div class="inline-action-row">
                <input type="text" id="detailsProxyInput" placeholder="host:port, http://host:port or socks5://user:pass@host:port" value="${escapeAttr(device.proxy || '')}" style="flex:1;">
                <button type="button" class="btn btn-small btn-primary" data-save-proxy="${escapeAttr(device.name)}">Save</button>
                <button type="button" class="btn btn-small btn-secondary" data-clear-proxy="${escapeAttr(device.name)}">Clear</button>
            </div>
            <small class="hint">
                Accepted: <code>host:port</code> (HTTP), <code>http://host:port</code>,
                <code>https://host:port</code>, <code>socks5://host:port</code>,
                <code>socks5h://host:port</code>, <code>socks4://host:port</code>, and any of
                them with <code>user:pass@</code>.
                On a <strong>running</strong> device the proxy is applied immediately (HTTP through
                Android's global proxy, SOCKS through the same setting with a
                <code>socks5://</code> value). On a stopped device it is saved and passed to the
                emulator as <code>-http-proxy</code> on the next launch.
                ${device.proxy ? `<br>Saved: <code>${escapeHtml(device.proxy)}</code>` : ''}
            </small>

            <div class="details-section-heading">
                <h5>Cameras — two independent sensors</h5>
            </div>
            ${(() => {
                // Each facing is spoofed as its own physical sensor
                // (camera_hooks.js); show what apps will actually see.
                const specs = (identity && identity.camera_specs) || device.camera_specs || {};
                const b = specs.back, f = specs.front;
                if (!b && !f) {
                    return '<small class="hint">Phone profile metadata is generated on the next launch; actual capture capabilities depend on the webcam.</small>';
                }
                const row = (label, s) => s ? `
                    <div class="camera-spec-row">
                        <span class="camera-spec-face">${label}</span>
                        <span class="camera-spec-model">${escapeHtml(s.model || 'sensor')}</span>
                        <span class="camera-spec-meta">${s.res_width}×${s.res_height} · f/${escapeHtml(String(s.aperture))} · ${escapeHtml(String(s.focal_length))} mm · ${escapeHtml(String(s.orientation))}°</span>
                        <span class="camera-spec-meta mono">sn ${escapeHtml(s.serial || '')}</span>
                    </div>` : '';
                return `<small class="hint">Target phone profile (not actual webcam capabilities)</small><div class="camera-specs">${row('Back', b)}${row('Front', f)}</div>`;
            })()}
            <div class="camera-grid">
                <div>
                    <small class="hint">Back camera source</small>
                    <input type="text" id="detailsCameraBack" list="cameraOptions"
                        value="${escapeAttr((device.camera && device.camera.back) || 'virtualscene')}">
                </div>
                <div>
                    <small class="hint">Front camera source</small>
                    <input type="text" id="detailsCameraFront" list="cameraOptions"
                        value="${escapeAttr((device.camera && device.camera.front) || 'emulated')}">
                </div>
            </div>
            <div class="inline-action-row">
                <button class="btn btn-small btn-secondary" data-camera-preset="independent" data-device="${escapeAttr(device.name)}"
                        title="Back = host webcam0, front = host webcam1: two physically different real cameras">
                    Two different webcams
                </button>
                <button class="btn btn-small btn-secondary" data-camera-preset="synthetic" data-device="${escapeAttr(device.name)}"
                        title="Back = virtual scene, front = emulated: two different virtual sources">
                    Two virtual sources
                </button>
                <button class="btn btn-small btn-primary" data-save-cameras="${escapeAttr(device.name)}">
                    Save cameras
                </button>
            </div>
            <small class="hint">
                <code>webcam0</code>/<code>webcam1</code> pass different PC webcams through, one per facing —
                the only way to get two different real images. Available resolutions and camera
                controls come from the emulator and webcam; phone-like metadata is best effort.
                ${device.running ? ' Restart the device to apply source changes.' : ''}
            </small>

            ${device.running ? `
                <div class="details-section-heading">
                    <h5>Settings app health</h5>
                    <button type="button" class="copy-btn" data-verify-pipeline="${escapeAttr(device.name)}"
                            title="Check every link of the chain: device, props, identity, frida, spawn gating and Settings">
                        Verify everything
                    </button>
                    <button type="button" class="copy-btn" data-check-settings="${escapeAttr(device.name)}">
                        Check &amp; fix Settings
                    </button>
                </div>
                <small class="hint">
                    Opens the Android Settings app on the device. If it is being killed
                    ("Settings keeps stopping"), this finds out why — a Frida session or
                    armed spawn gate, a system property holding a phone value, or the
                    app's own cache — repairs it and re-checks.
                </small>
                <div id="detailsSettingsHealth" class="settings-health"></div>

                <div class="details-section-heading">
                    <h5>Android Crash Log (logcat -b crash)</h5>
                    <button type="button" class="copy-btn" data-load-crash-log="${escapeAttr(device.name)}">Fetch crash log</button>
                </div>
                <pre class="log-pre" id="detailsCrashLogPre" style="display:none;"></pre>
            ` : ''}

            ${runtime && runtime.log_tail ? `
                <div class="details-section-heading">
                    <h5>Emulator Log (Tail)</h5>
                    <button type="button" class="copy-btn" data-copy-log="1">Copy log</button>
                </div>
                <pre class="log-pre" id="detailsLogPre">${escapeHtml(runtime.log_tail)}</pre>
            ` : ''}
        `;

        modal.classList.add('active');
    } catch (error) {
        // A generic message here hid a real bug (an out-of-scope variable in the
        // template) behind a wall of identical "Failed to load device details"
        // toasts. Say what actually broke so it is diagnosable from the UI.
        console.error('showDeviceDetails failed:', error);
        showToast(`Failed to load device details: ${error && error.message ? error.message : error}`, 'error');
    }
}

// --- on-card proxy panel: interactions ------------------------------------
function proxyPanelEl(name) {
    return document.querySelector(`[data-proxy-panel="${CSS.escape(name)}"]`);
}

function paintProxyFeedback(name, report) {
    const panel = proxyPanelEl(name);
    if (!panel) return;
    const box = panel.querySelector(`[data-proxy-feedback="${CSS.escape(name)}"]`);
    if (!box) return;
    box.className = 'proxy-hint';
    if (!report || report.empty) {
        box.innerHTML = '<span class="proxy-hint-idle">Type a proxy: host:port, http://host:port or socks5://user:pass@host:port</span>';
        return;
    }
    if (!report.valid) {
        box.classList.add('is-invalid');
        box.innerHTML = `<span class="proxy-hint-bad">✕ ${escapeHtml(report.error || 'Not a valid proxy')}</span>`;
        return;
    }
    const type = (report.type || report.scheme || 'http').toUpperCase();
    box.classList.add('is-valid');
    box.innerHTML = `<span class="proxy-hint-ok">✓ ${escapeHtml(type)}`
        + ` · ${escapeHtml(report.host)} : ${report.port}`
        + `${report.has_credentials || report.hasCredentials ? ' · with login' : ''}</span>`
        + `<span class="proxy-hint-normal">${escapeHtml(report.normalised || '')}</span>`;
}

// Validate locally for instant feedback, then let the SERVER confirm. A URL the
// server accepts must never be shown as invalid - that was the reported bug.
let proxyValidateTimer = null;
const proxyValidated = new Map();

function renderProxyFeedback(name, value) {
    const local = parseProxyInput(value);
    paintProxyFeedback(name, local);
    if (local.empty) return;
    clearTimeout(proxyValidateTimer);
    proxyValidateTimer = setTimeout(async () => {
        try {
            const res = await fetch('/api/proxy/parse', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ proxy: value })
            });
            const report = await res.json();
            proxyValidated.set(name, report);
            // Only override when the user is still on the same text.
            const input = document.querySelector(`[data-proxy-input="${CSS.escape(name)}"]`);
            if (input && input.value.trim() === String(value).trim()) {
                paintProxyFeedback(name, report);
            }
        } catch (e) {
            // Offline: the local verdict stands.
        }
    }, 220);
}

// The switch: turning it off clears the proxy everywhere (profile + running
// emulator), turning it on opens the field.
async function toggleProxy(name) {
    const device = devices.find(d => d.name === name);
    if (!device) return;
    const isOn = Boolean(device.proxy) || proxyEditing.has(name);
    if (isOn) {
        proxyEditing.delete(name);
        proxyDrafts.delete(name);
        await sendProxy(name, '', { turningOff: true });
    } else {
        proxyEditing.add(name);
        renderDevices();
        const input = document.querySelector(`[data-proxy-input="${CSS.escape(name)}"]`);
        if (input) input.focus();
    }
}

function withSelectedScheme(name, raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.includes('://')) return trimmed;
    const scheme = proxySchemes.get(name) || 'socks5';
    return `${scheme}://${trimmed}`;
}

async function applyProxy(name) {
    const device = devices.find(d => d.name === name);
    const input = document.querySelector(`[data-proxy-input="${CSS.escape(name)}"]`);
    const raw = withSelectedScheme(name, input ? input.value : (proxyDrafts.get(name) || ''));
    if (!raw) {
        showToast('Type a proxy first, or switch the proxy off', 'info');
        if (input) input.focus();
        return;
    }
    const report = parseProxyInput(raw);
    if (!report.valid) {
        // The local parser is only a fast path: ask the server before refusing,
        // so a value the backend accepts is never blocked in the UI.
        let server = null;
        try {
            const res = await fetch('/api/proxy/parse', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ proxy: raw })
            });
            server = await res.json();
        } catch (e) { /* offline: fall back to the local verdict */ }
        if (!server || !server.valid) {
            paintProxyFeedback(name, server || report);
            showToast((server && server.error) || report.error || 'That proxy is not valid', 'error');
            if (input) input.focus();
            return;
        }
    }
    proxyDrafts.set(name, raw);
    await sendProxy(name, raw);
}

async function sendProxy(name, proxy, { turningOff = false } = {}) {
    busyActions.set(name, 'proxy');
    renderDevices();
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/proxy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy })
        });
        const data = await res.json();
        if (!data.success) {
            showToast(data.error || 'Could not update the proxy', 'error');
            const dev = devices.find(d => d.name === name);
            if (dev) dev.proxy_error = data.error || 'Could not update the proxy';
            return;
        }
        // Reflect it immediately instead of waiting for the next poll.
        const dev = devices.find(d => d.name === name);
        if (dev) {
            dev.proxy = data.proxy || null;
            dev.proxy_live = Boolean(data.live_applied);
            dev.proxy_error = null;
        }
        if (turningOff) proxyEditing.delete(name);
        // "Turned off" is a completed action, not a pending one.
        const appliedNow = turningOff || data.live_applied === true;
        showToast(data.message || (turningOff ? 'Proxy turned off' : 'Proxy updated'),
                  appliedNow ? 'success' : 'info');
        await loadDevices();
        renderDevices();
    } catch (e) {
        showToast('Could not update the proxy', 'error');
    } finally {
        busyActions.delete(name);
        renderDevices();
    }
}

async function saveProxy(name, clear) {
    const input = document.getElementById('detailsProxyInput');
    const proxy = clear ? '' : (input ? input.value.trim() : '');
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/proxy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy })
        });
        const data = await res.json();
        if (data.success) {
            if (clear && input) input.value = '';
            proxyDrafts.delete(name);
            if (!clear) proxyEditing.add(name);
            // Say whether it went live or is waiting for the next launch - a
            // green toast that hides "saved but not applied" is how a proxy
            // looks broken.
            const appliedNow = data.live_applied === true || clear;
            showToast(data.message || 'Proxy updated', appliedNow ? 'success' : 'info');
            await loadDevices();
            renderDevices();
        } else {
            showToast(data.error || 'Failed to update proxy', 'error');
            if (input) input.focus();
        }
    } catch (e) {
        showToast('Failed to update proxy', 'error');
    }
}

async function regenerateIdentity(name) {
    if (!confirm(`Generate a brand-new unique identity (IMEI, Android ID, serial, MAC, fingerprint) for "${name}"?`)) {
        return;
    }
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/regenerate-identity`, {
            method: 'POST'
        });
        const data = await res.json();
        if (data.success) {
            showToast(data.message || 'New identity generated', 'success');
            await loadDevices();
            showDeviceDetails(name);
        } else {
            showToast(data.error || 'Failed to regenerate identity', 'error');
        }
    } catch (e) {
        showToast('Failed to regenerate identity', 'error');
    }
}

async function hookCustomPackage(name) {
    const input = document.getElementById('detailsHookPackage');
    const pkg = input ? input.value.trim() : '';
    if (!pkg) {
        showToast('Enter an Android package name first (e.g. com.example.app)', 'warning');
        return;
    }
    showToast(`Injecting hooks into ${pkg}…`, 'info');
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/hook-app`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ package: pkg, spawn: false })
        });
        const data = await res.json();
        if (data.success) {
            showToast(data.message || `Hooks active in ${pkg}`, 'success');
        } else {
            showToast(data.error || `Failed to hook ${pkg}`, 'error');
        }
    } catch (e) {
        showToast(`Failed to hook ${pkg}`, 'error');
    }
}

async function loadCrashLog(name) {
    const pre = document.getElementById('detailsCrashLogPre');
    if (pre) {
        pre.style.display = 'block';
        pre.textContent = 'Reading logcat -b crash…';
    }
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/crash-log`);
        const data = await res.json();
        if (pre) {
            pre.textContent = data.success ? data.crash_log : (data.error || 'Failed to fetch crash log');
        }
    } catch (e) {
        if (pre) pre.textContent = 'Failed to fetch crash log';
    }
}

// "Settings keeps stopping": find the real cause, fix it, say what happened.
// "It says 24/24 verified but the phone is broken" - this asks each link of
// the chain and shows what was actually OBSERVED. A check that could not run is
// reported as SKIP, never as a pass, which is what makes the verdict useful.
async function verifyPipeline(name) {
    const box = document.getElementById('detailsSettingsHealth');
    if (box) box.innerHTML = '<small class="hint">Verifying the whole chain on the device… (Settings is opened for real)</small>';
    showToast('Verifying spoofing end to end…', 'info');

    let data;
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ repair: true })
        });
        data = await res.json();
    } catch (e) {
        if (box) box.innerHTML = '<small class="hint">Could not run the verification.</small>';
        showToast('Could not run the verification', 'error');
        return;
    }

    if (!data.success) {
        if (box) box.innerHTML = `<small class="hint">${escapeHtml(data.error || 'Verification failed')}</small>`;
        showToast(data.error || 'Verification failed', 'error');
        return;
    }

    const icon = { pass: '✓', fail: '✗', skip: '–' };
    const cls = { pass: 'ok', fail: 'bad', skip: 'warn' };
    const rows = (data.checks || []).map(c => `
        <li class="verify-row">
            <span class="pill ${cls[c.status] || ''}">${icon[c.status] || '?'} ${escapeHtml(c.status.toUpperCase())}</span>
            <strong>${escapeHtml(c.label)}</strong>
            <div class="hint">${escapeHtml(c.detail)}</div>
        </li>`).join('');
    const verdict = data.verdict === 'pass'
        ? `<span class="pill ok">✓ The spoof works on this device</span>`
        : (data.verdict === 'skip'
            ? `<span class="pill warn">– Nothing could be verified</span>`
            : `<span class="pill bad">✗ The spoof does NOT work yet</span>`);

    if (box) {
        box.innerHTML = `
            <div class="settings-health-report">
                ${verdict}
                <p class="hint">${escapeHtml(data.summary || '')}</p>
                <ul class="verify-list">${rows}</ul>
            </div>`;
    }
    showToast(
        data.verdict === 'pass' ? 'Verified: the spoof works on this device' : data.summary,
        data.verdict === 'pass' ? 'success' : 'warning'
    );
}

async function checkSettingsHealth(name) {
    const box = document.getElementById('detailsSettingsHealth');
    if (box) box.innerHTML = '<small class="hint">Checking the Settings app… (it is opened on the device)</small>';
    showToast('Checking the Settings app on the device…', 'info');

    let data;
    try {
        const res = await fetch(`/api/devices/${encodeURIComponent(name)}/settings-health`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ repair: true })
        });
        data = await res.json();
    } catch (e) {
        if (box) box.innerHTML = '<small class="hint">Could not run the check.</small>';
        showToast('Could not run the Settings check', 'error');
        return;
    }

    if (!data.success) {
        if (box) box.innerHTML = `<small class="hint">${escapeHtml(data.error || 'Check failed')}</small>`;
        showToast(data.error || 'Settings check failed', 'error');
        return;
    }

    const steps = (data.steps || []).map(s => `<li>${escapeHtml(s)}</li>`).join('');
    const crash = data.crash_log
        ? `<details><summary>Crash log</summary><pre class="log-pre">${escapeHtml(data.crash_log)}</pre></details>`
        : '';
    const verdict = data.healthy
        ? `<span class="pill ok">✓ Settings works</span>`
        : `<span class="pill bad">✗ Settings still crashes</span>`;
    const cause = data.cause_label
        ? `<p class="hint">Cause: <strong>${escapeHtml(data.cause_label)}</strong></p>` : '';
    const fix = data.repair_detail
        ? `<p class="hint">Repair: ${escapeHtml(data.repair_detail)}</p>` : '';
    const props = Object.keys(data.guarded_props || {}).length
        ? `<p class="hint">Properties with phone values: ${escapeHtml(
              Object.entries(data.guarded_props).map(([k, v]) => `${k}=${v}`).join(', '))}</p>`
        : '';

    if (box) {
        box.innerHTML = `
            <div class="settings-health-report">
                ${verdict}${cause}${fix}${props}
                <ul class="hint">${steps}</ul>
                ${crash}
            </div>`;
    }
    showToast(
        data.healthy
            ? 'Settings opens correctly now'
            : `Settings still fails: ${data.cause_label || 'unknown cause'}`,
        data.healthy ? 'success' : 'error'
    );
}

function useWebcamForBothDetails() {
    // Both facings then see the *same* host webcam - one shared camera. The
    // sensors still get independent identities, but the images are identical.
    document.getElementById('detailsCameraFront').value = 'webcam0';
    document.getElementById('detailsCameraBack').value = 'webcam0';
    showToast('Both cameras now use webcam0 (same images). Use webcam0 + webcam1 for independent real cameras.', 'warning');
}

function applyCreateCameraPreset(preset) {
    const frontEl = document.getElementById('cameraFront');
    const backEl = document.getElementById('cameraBack');
    if (!frontEl || !backEl) return;
    const pair = preset === 'independent' ? ['webcam1', 'webcam0'] : ['emulated', 'virtualscene'];
    frontEl.value = pair[0];
    backEl.value = pair[1];
    showToast(preset === 'independent'
        ? 'Back = webcam0, front = webcam1 — two different real cameras'
        : 'Back = virtual scene, front = emulated — two different virtual sources', 'info');
}

function applySettingsCameraPreset(preset) {
    const frontEl = document.getElementById('settingsCameraFront');
    const backEl = document.getElementById('settingsCameraBack');
    if (!frontEl || !backEl) return;
    frontEl.value = preset === 'independent' ? 'webcam1' : 'emulated';
    backEl.value = preset === 'independent' ? 'webcam0' : 'virtualscene';
    showToast('Defaults updated — click Save to keep them', 'info');
}

function applyCameraPreset(preset) {
    // Presets for "front and back are independent": either two different
    // host webcams (two genuinely different real images) or two different
    // synthetic sources (distinct scenes, still spoofed as distinct sensors).
    const frontEl = document.getElementById('detailsCameraFront');
    const backEl = document.getElementById('detailsCameraBack');
    if (!frontEl || !backEl) return;
    if (preset === 'independent') {
        backEl.value = 'webcam0';
        frontEl.value = 'webcam1';
        showToast('Back = webcam0, front = webcam1 (two different real cameras) — click Save cameras', 'info');
    } else if (preset === 'synthetic') {
        backEl.value = 'virtualscene';
        frontEl.value = 'emulated';
        showToast('Back = virtual scene, front = emulated (two different virtual sources) — click Save cameras', 'info');
    }
    [frontEl, backEl].forEach(el => {
        el.classList.add('pulse-once');
        setTimeout(() => el.classList.remove('pulse-once'), 1200);
    });
}

async function saveCameras(name) {
    const front = document.getElementById('detailsCameraFront').value.trim();
    const back = document.getElementById('detailsCameraBack').value.trim();

    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(name)}/camera`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ front, back })
        });
        const data = await response.json();

        if (data.success) {
            const restart = data.needs_restart ? ' Restart the device to apply.' : '';
            showToast(`Cameras saved: front=${data.camera.front}, back=${data.camera.back}.${restart}`, 'success');
            if (data.warning) {
                // e.g. both facings use the same source -> one shared camera
                showToast(data.warning, 'warning');
            }
            await loadDevices();
        } else {
            showToast(data.error || 'Invalid camera settings', 'error');
        }
    } catch (error) {
        showToast('Failed to save cameras', 'error');
    }
}

// =========================================
// SEARCH, FILTER & RENDER
// =========================================

function setDeviceSearch(value) {
    deviceSearchQuery = (value || '').trim().toLowerCase();
    renderDevices();
}

function setDeviceFilter(filter) {
    deviceStatusFilter = filter || 'all';
    document.querySelectorAll('.filter-pill').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.filter === deviceStatusFilter);
    });
    renderDevices();
}

function getFilteredDevices() {
    return devices.filter(d => {
        if (deviceStatusFilter === 'running' && !d.running && !d.starting) return false;
        if (deviceStatusFilter === 'stopped' && (d.running || d.starting)) return false;
        if (deviceSearchQuery) {
            const hay = `${d.name || ''} ${d.model || ''} ${d.brand || ''} android ${d.android_version || ''} ${d.serial || ''}`.toLowerCase();
            if (!hay.includes(deviceSearchQuery)) return false;
        }
        return true;
    });
}

// ---------------------------------------------------------------------------
// Proxy panel (on the card)
// ---------------------------------------------------------------------------
// The proxy used to live only inside Details and only reported "saved": you
// could not see whether it was on, and an unparseable string just said
// "invalid". This panel is on the card: a switch, a field that validates as
// you type (showing exactly what was parsed), and Apply that changes the
// running emulator immediately and honestly reports what happened.

function proxyStatusTitle(device) {
    if (!device.proxy) return 'No proxy configured';
    const live = device.proxy_live;
    return `${device.proxy}${live ? ' - applied on the running emulator'
        : ' - saved; it is passed as -http-proxy on the next launch'}`;
}

// What the user typed, as far as we can tell locally. Mirrors the server-side
// parser's accepted forms so the field can turn green/red before Apply.
function parseProxyInput(raw) {
    const text = String(raw || '').trim();
    if (!text) return { valid: false, empty: true, error: '' };
    const cleaned = text.replace(/ : /g, ':').replace(/: /g, ':').replace(/ :/g, '');
    const withScheme = cleaned.includes('://') ? cleaned : `http://${cleaned}`;
    let url;
    try {
        url = new URL(withScheme);
    } catch (e) {
        return { valid: false, error: 'That does not look like host:port' };
    }
    const aliases = {
        http: 'http', https: 'https', socks: 'socks5', socks5: 'socks5',
        socks5h: 'socks5', socks4: 'socks4', socks4a: 'socks4',
    };
    const scheme = (url.protocol || '').replace(':', '').toLowerCase();
    const type = aliases[scheme];
    if (!type) {
        return {
            valid: false,
            error: `Unsupported scheme "${scheme}" - use http, https, socks5 or socks4`,
        };
    }
    if (!url.hostname) return { valid: false, error: 'Missing host' };
    if (/\s/.test(url.hostname)) return { valid: false, error: 'The host has a space in it' };
    const port = url.port ? Number(url.port) : (type === 'http' || type === 'https' ? 8080 : 1080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { valid: false, error: `Port must be 1-65535 (got ${url.port || '-'})` };
    }
    const credentials = url.username
        ? `${url.username}${url.password ? ':' + url.password : ''}@`
        : '';
    return {
        valid: true,
        scheme,
        type,
        host: url.hostname,
        port,
        hasCredentials: Boolean(url.username),
        normalised: `${type}://${credentials}${url.hostname}:${port}`,
        error: null,
    };
}

function buildProxyPanel(device, { busy, isDisabled, nameAttr }) {
    const has = Boolean(device.proxy);
    const live = Boolean(device.proxy_live);
    const on = has || proxyEditing.has(device.name);
    const stateLabel = !has
        ? (proxyEditing.has(device.name) ? 'Not set' : 'Off')
        : (live ? 'Live' : 'Saved');
    const stateCls = !has ? 'off' : (live ? 'live' : 'saved');
    const error = device.proxy_error
        ? `<div class="proxy-error" role="alert">⚠ ${escapeHtml(device.proxy_error)}</div>`
        : '';
    const value = proxyDrafts.has(device.name)
        ? proxyDrafts.get(device.name)
        : (device.proxy || '');
    const schemeMatch = String(value).trim().match(/^([a-zA-Z0-9+.-]+):\/\//);
    const currentScheme = (schemeMatch && ['http', 'https', 'socks5', 'socks4'].includes(schemeMatch[1].toLowerCase()))
        ? schemeMatch[1].toLowerCase()
        : (proxySchemes.get(device.name) || ((device.proxy || '').split('://')[0] || 'socks5').toLowerCase());
    const busyCls = busy === 'proxy' ? ' is-busy' : '';
    return `
    <div class="proxy-panel ${on ? 'is-on' : 'is-off'}${busyCls}" data-proxy-panel="${nameAttr}">
        <div class="proxy-head">
            <button type="button" class="proxy-toggle ${on ? 'is-on' : ''}"
                    role="switch" aria-checked="${on ? 'true' : 'false'}"
                    aria-label="Proxy for ${nameAttr}"
                    data-proxy-toggle="${nameAttr}"
                    ${isDisabled ? 'aria-disabled="true"' : ''}>
                <span class="proxy-toggle-knob" aria-hidden="true"></span>
            </button>
            <span class="proxy-title">Proxy</span>
            <span class="proxy-state ${stateCls}">${escapeHtml(stateLabel)}</span>
            ${has ? `<button type="button" class="proxy-icon-btn" data-proxy-copy="${nameAttr}"
                              title="Copy the proxy" aria-label="Copy the proxy">⧉</button>` : ''}
        </div>
        ${on ? `
        <div class="proxy-body">
            <div class="proxy-field-row">
                <select class="proxy-scheme" data-proxy-scheme="${nameAttr}"
                        aria-label="Proxy type for ${nameAttr}"
                        ${isDisabled ? 'disabled' : ''}>
                    <option value="socks5" ${currentScheme === 'socks5' ? 'selected' : ''}>SOCKS5</option>
                    <option value="http" ${currentScheme === 'http' ? 'selected' : ''}>HTTP</option>
                    <option value="https" ${currentScheme === 'https' ? 'selected' : ''}>HTTPS</option>
                    <option value="socks4" ${currentScheme === 'socks4' ? 'selected' : ''}>SOCKS4</option>
                </select>
                <input type="text" class="proxy-input" id="proxyInput-${nameAttr}"
                       data-proxy-input="${nameAttr}"
                       spellcheck="false" autocomplete="off" autocapitalize="off"
                       placeholder="host:port  ·  user:pass@host:port"
                       value="${escapeAttr(value)}"
                       aria-label="Proxy for ${nameAttr}"
                       ${isDisabled ? 'aria-disabled="true"' : ''}>
                <button type="button" class="proxy-apply" data-proxy-apply="${nameAttr}"
                        ${isDisabled ? 'aria-disabled="true"' : ''}>
                    ${busy === 'proxy' ? '⏳ Applying…' : (live ? 'Re-apply' : 'Apply')}
                </button>
            </div>
            <div class="proxy-hint" data-proxy-feedback="${nameAttr}"></div>
            <div class="proxy-meta">
                ${has
                    ? `<span class="proxy-meta-item">${live
                        ? '<b class="proxy-dot live"></b> Applied on the running emulator'
                        : '<b class="proxy-dot saved"></b> Saved - applied when the device launches'}</span>`
                    : '<span class="proxy-meta-item">Not configured yet</span>'}
                ${device.proxy ? `<span class="proxy-meta-item mono">${escapeHtml(device.proxy)}</span>` : ''}
                ${device.proxy_ip ? `<span class="proxy-meta-item mono">IP: ${escapeHtml(device.proxy_ip)}</span>` : (device.proxy_ip_error ? `<span class="proxy-meta-item">IP check: ${escapeHtml(device.proxy_ip_error)}</span>` : '')}
            </div>
            ${error}
        </div>` : ''}
    </div>`;
}

function buildSpoofTag(device) {
    if (!device.running) return '';
    const report = device.spoof_report;
    if (report && report.verified) {
        const verified = Object.keys(report.verified || {}).length;
        const failed = (report.failed || []).length;
        const total = verified + failed;
        const method = report.method || 'spoof';
        if (total > 0 && failed === 0) {
            return `<span class="device-tag tag-ok tag-clickable" data-action="details" data-device="${escapeAttr(device.name)}" title="All ${total} hardware props verified (${escapeAttr(method)}) — click to inspect">✓ ${verified}/${total} props</span>`;
        }
        if (total > 0) {
            return `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${escapeAttr(device.name)}" title="${failed} prop(s) did not match (${escapeAttr(method)}) — click to inspect">⚠ ${verified}/${total} props</span>`;
        }
    }
    if (device.spoof_error) {
        return `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${escapeAttr(device.name)}" title="${escapeAttr(device.spoof_error)}">⚠ Spoof incomplete</span>`;
    }
    return '';
}

// ---------------------------------------------------------------------------
// Boot progress panel
// ---------------------------------------------------------------------------
// A first boot takes minutes. The card used to say only "Starting…" for the
// whole chain, so there was no way to tell a slow boot from a hung one. These
// phases mirror `DeviceManager.LAUNCH_PHASES`; the server sends which one is
// running plus everything that has already finished.
const BOOT_PHASES = [
    ['preparing', 'Checking SDK, AVD and ports'],
    ['starting', 'Starting the emulator'],
    ['booting', 'Booting Android'],
    ['rooting', 'Enabling root'],
    ['spoofing', 'Applying & verifying the spoof'],
    ['hooking', 'Attaching Frida hooks'],
    ['finishing', 'Finishing up'],
];

let bootPollTimer = null;

function formatElapsed(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60) return `${total}s`;
    const m = Math.floor(total / 60);
    return `${m}m ${String(total % 60).padStart(2, '0')}s`;
}

// Fast refresh while something is booting, so the panel moves every second
// instead of jumping every 10s (the idle auto-refresh interval).
function ensureBootPolling() {
    // Poll fast while a card is genuinely busy: booting tells us what the
    // boot panel should say next, stopping tells us when the emulator is
    // really gone. Both used to leave the card on a 10 s idle refresh.
    const starting = devices.some(d => d.starting || d.stopping);
    if (starting && !bootPollTimer) {
        bootPollTimer = setInterval(() => { loadDevices(); }, 1200);
    } else if (!starting && bootPollTimer) {
        clearInterval(bootPollTimer);
        bootPollTimer = null;
    }
}

function buildBootPanel(device) {
    const bp = device.boot_progress;
    if (!bp) {
        // No record yet (or an older backend): never leave the card silent.
        return `<div class="starting-banner">Booting AVD → auto-root → spoof → Frida hooks…</div>`;
    }

    const phases = (bp.phases && bp.phases.length)
        ? bp.phases
        : BOOT_PHASES.map(([key, label]) => ({ key, label }));
    const index = Number.isInteger(bp.index) ? bp.index : 0;
    const percent = Math.max(0, Math.min(100, Math.round(Number(bp.percent) || 0)));
    const failed = Boolean(bp.failed);

    const rows = phases.map((phase, i) => {
        let state = 'pending';
        if (failed && i === index) state = 'failed';
        else if (i < index) state = 'done';
        else if (i === index) state = 'active';
        const icon = state === 'done'
            ? '<span class="boot-icon boot-icon-done" aria-hidden="true">✓</span>'
            : state === 'failed'
                ? '<span class="boot-icon boot-icon-failed" aria-hidden="true">✕</span>'
                : state === 'active'
                    ? '<span class="boot-icon boot-icon-active" aria-hidden="true"></span>'
                    : '<span class="boot-icon boot-icon-pending" aria-hidden="true">○</span>';
        const verb = state === 'done' ? 'done' : (state === 'failed' ? 'failed'
            : (state === 'active' ? 'in progress' : 'waiting'));
        // What this step actually reported, so a finished step proves it ran
        // instead of leaving a bare tick with no evidence.
        const last = (bp.history || []).filter(h => h.phase === phase.key).pop();
        const note = (state === 'done' && last && last.text)
            ? `<span class="boot-step-note">${escapeHtml(last.text)}</span>`
            : '';
        return `<li class="boot-step ${state}" title="${escapeAttr(phase.label)} — ${verb}">
                    ${icon}<span class="boot-step-body">
                        <span class="boot-step-label">${escapeHtml(phase.label)}</span>
                        ${note}
                    </span>
                </li>`;
    }).join('');

    const quiet = Number(bp.since_change || 0);
    const stalled = Boolean(bp.stalled) || (!failed && quiet >= 20 && index > 0);
    // Saying how long a step has been quiet is what separates "slow" from
    // "wedged" - the panel used to repeat one sentence for minutes.
    const quietNote = (!failed && quiet >= 20)
        ? `<span class="boot-quiet">${stalled ? 'no new step for ' : 'quiet for '}${formatElapsed(quiet)}</span>`
        : '';
    const detail = bp.detail
        ? `<div class="boot-now ${failed ? 'is-failed' : (stalled ? 'is-quiet' : '')}">
               <span class="boot-now-label">${failed ? 'Failed' : (stalled ? 'Still' : 'Now')}</span>
               <span class="boot-now-text">${escapeHtml(bp.detail)}</span>
               ${quietNote}
           </div>`
        : '';

    return `
        <div class="boot-panel ${failed ? 'is-failed' : ''}" role="status" aria-live="polite"
             aria-label="Boot progress for ${escapeAttr(device.name)}">
            <div class="boot-panel-head">
                <span class="boot-title">${failed ? '⚠ Launch failed' : 'Starting device'}</span>
                <span class="boot-meta">${formatElapsed(bp.elapsed)}${failed ? '' : ` · step ${Math.min(index + 1, phases.length)}/${phases.length}`}</span>
            </div>
            <div class="boot-bar-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"
                 aria-valuenow="${percent}" aria-valuetext="${escapeAttr(bp.label || '')} ${percent}%">
                <div class="boot-bar-fill" style="width:${percent}%"></div>
            </div>
            <ol class="boot-steps">${rows}</ol>
            ${detail}
        </div>`;
}

function renderDevices() {
    const grid = document.getElementById('devicesGrid');
    const countBadge = document.getElementById('deviceCountBadge');
    const filtered = getFilteredDevices();

    if (countBadge) {
        countBadge.textContent = filtered.length === devices.length
            ? String(devices.length)
            : `${filtered.length}/${devices.length}`;
    }

    if (devices.length === 0) {
        grid.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>
                </div>
                <h3>No virtual devices yet</h3>
                <p>
                    Nothing is created for you - the starter device this app used to
                    invent on first start is gone, so the first phone in this list is
                    always one <em>you</em> picked: model, cameras and all.
                </p>
                <p class="hint">
                    Pick a model, then create it with hardware spoofing, a unique
                    IMEI/serial and automatic Frida hooks.
                </p>
                <button class="btn btn-primary" onclick="showCreateDialog()">+ Choose a model &amp; create a device</button>
            </div>
        `;
        updateStats();
        return;
    }

    if (filtered.length === 0) {
        grid.innerHTML = `
            <div class="empty-state">
                <h3>No matching devices</h3>
                <p>No devices match your current search or filter.</p>
                <button class="btn btn-secondary btn-sm" onclick="clearDeviceFilters()">Clear filters</button>
            </div>
        `;
        updateStats();
        return;
    }

    grid.innerHTML = filtered.map(device => {
        const nameAttr = escapeAttr(device.name);
        const busy = busyActions.get(device.name);
        const isDisabled = Boolean(busy);
        // A failed launch must be retryable in one click: "Launch" is shown
        // as "↻ Retry launch" (and stops nagging until the next attempt).
        const failed = Boolean(device.launch_error) && !device.running && !device.starting;
        // Someone closed the emulator window (or it crashed): the device is not
        // running any more, but leftover processes can still hold its ports -
        // that is exactly when Launch used to do nothing at all.
        const orphaned = Boolean(device.emulator_gone) && !device.running &&
            !device.starting && !device.stopping;
        const stopping = Boolean(device.stopping) || busy === 'stopping';
        const stateCls = device.starting ? 'starting'
            : stopping ? 'stopping'
            : (device.running ? 'running' : 'stopped');
        const cardStateCls = device.starting ? 'is-starting'
            : stopping ? 'is-stopping'
            : (device.running ? 'is-running' : '');
        const usesWebcam = device.camera &&
            (device.camera.front === 'webcam0' || device.camera.back === 'webcam0');

        return `
        <div class="device-card ${cardStateCls}">
            <div class="device-header">
                <div class="device-info">
                    <h3 title="${nameAttr}">${escapeHtml(device.name)}</h3>
                    <div class="device-model">
                        <span>${escapeHtml(device.model)}</span>
                        ${device.running && device.serial
                            ? `<span class="device-serial-chip">${escapeHtml(device.serial)}</span>`
                            : ''}
                    </div>
                </div>
                <div class="device-status ${stateCls}">
                    <span class="status-dot"></span>
                    ${device.starting
                        ? `Starting${device.boot_progress && device.boot_progress.percent ? ` ${device.boot_progress.percent}%` : '…'}`
                        : stopping
                            ? 'Stopping…'
                            : (device.running ? 'Running' : (orphaned ? 'Emulator closed' : 'Stopped'))}
                </div>
            </div>

            ${device.starting ? buildBootPanel(device) : ''}

            <div class="device-details">
                <span class="device-tag">Android ${escapeHtml(device.android_version)}</span>
                <span class="device-tag">${escapeHtml(device.brand)}</span>
                ${buildSpoofTag(device)}
                ${device.launch_error && !device.running
                    ? `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${nameAttr}" title="${escapeAttr(device.launch_error)}">⚠ Launch failed</span>`
                    : ''}
                ${device.stop_error
                    ? `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${nameAttr}" title="${escapeAttr(device.stop_error)}">⚠ Stop didn't finish</span>`
                    : ''}
                ${device.running && device.runtime_stale
                    ? `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${nameAttr}" title="${escapeAttr(device.runtime_stale_reason || 'The emulator restarted and lost its spoofing/hooks - click Restore')}">⚠ Needs restore</span>`
                    : ''}
                ${device.running && device.hooks_in_flight
                    ? '<span class="device-tag tag-info" title="Injecting Frida anti-detect hooks in background…">◌ Hooks…</span>'
                    : (device.running && device.hooks_applied === true
                        ? '<span class="device-tag tag-ok" title="Frida anti-detect hooks attached and active">✓ Hooks</span>'
                        : (device.running && device.hooks_error
                            ? `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${nameAttr}" title="${escapeAttr(device.hooks_error)}">⚠ Hooks failed</span>`
                            : ''))}
                ${device.rootable === false
                    ? '<span class="device-tag tag-warn" title="Play Store image: adb root unavailable, Frida will not work">⚠ No root</span>'
                    : (device.rooted === true
                        ? '<span class="device-tag tag-ok" title="Rooted with adb root (auto-root after boot)">✓ Root</span>'
                        : (device.rooted === false && device.root_error
                            ? `<span class="device-tag tag-warn tag-clickable" data-action="details" data-device="${nameAttr}" title="${escapeAttr(device.root_error)}">⚠ Root failed</span>`
                            : '<span class="device-tag tag-ok" title="Google APIs image: adb root available (auto-roots on launch)">✓ Root capable</span>'))}
                ${device.proxy
                    ? `<span class="device-tag ${device.proxy_live ? 'tag-ok' : 'tag-info'}"
                             title="${escapeAttr(proxyStatusTitle(device))}">${device.proxy_live ? '✓ Proxy live' : '◌ Proxy saved'}</span>`
                    : ''}
                ${usesWebcam ? '<span class="device-tag tag-info" title="Real webcam passthrough (webcam0)">Webcam</span>' : ''}
            </div>

            ${buildProxyPanel(device, { busy, isDisabled, nameAttr })}

            ${orphaned ? `
            <div class="stopped-notice" role="status">
                <span class="stopped-notice-icon" aria-hidden="true">⚠</span>
                <span>
                    The emulator for this device is no longer running - you closed
                    it, or it exited. Its last state was cleaned up;
                    <strong>Kill device</strong> frees anything still holding
                    ${device.console_port ? `port ${device.console_port}` : 'its ports'}.
                </span>
            </div>` : ''}

            ${stopping ? `
            <div class="stopping-notice" role="status" aria-live="polite">
                <span class="stopping-spinner" aria-hidden="true"></span>
                <span>
                    Stopping the emulator${device.console_port ? ` on port ${device.console_port}` : ''}…
                    ${device.stop_started_at ? `<span class="stopping-elapsed" data-stop-started="${device.stop_started_at}"></span>` : ''}
                </span>
            </div>` : ''}

            <div class="device-actions">
                ${device.starting ? `
                    <button class="btn btn-danger btn-sm" data-action="stop" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="Abort launch and stop the emulator">${busy === 'stopping' ? 'Stopping…' : 'Stop'}</button>
                ` : stopping ? `
                    <button class="btn btn-danger btn-sm is-busy" disabled aria-disabled="true" title="The emulator is shutting down - wait for it to finish">⏳ Stopping…</button>
                ` : device.running ? `
                    <button class="btn btn-primary btn-sm" data-action="spoof" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="Re-apply identity spoofing and verify each prop with getprop">${busy === 'spoofing' ? 'Spoofing…' : '🎭 Spoof'}</button>
                    <button class="btn btn-warning btn-sm" data-action="hooks" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="(Re)inject the anti-detect Frida hooks">${busy === 'hooking' ? 'Hooking…' : '🔧 Hooks'}</button>
                    ${device.needs_restore || device.runtime_stale
                        ? `<button class="btn btn-success btn-sm" data-action="restore" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="Re-apply the spoofing + Frida hooks saved for this device (they were lost on reboot)">${busy === 'restoring' ? 'Restoring…' : '↻ Restore'}</button>`
                        : ''}
                    ${device.stop_error ? `<button class="btn btn-danger btn-sm" data-action="kill" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="Kill the emulator process tree and free this device's ports">${busy === 'killing' ? '⏳ Killing…' : '🔪 Kill device'}</button>` : ''}
                    <button class="btn btn-danger btn-sm" data-action="stop" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="${device.stop_error ? 'The last stop did not finish - click to try again, or use Kill device' : 'Shut down the emulator'}">${busy === 'stopping' ? 'Stopping…' : (device.stop_error ? '↻ Retry stop' : 'Stop')}</button>
                ` : `
                    <button class="btn btn-success btn-sm${busy === 'launching' ? ' is-busy' : ''}" data-action="launch" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="${failed ? 'The last launch failed - click to try again (Details shows the error)' : 'Boot the emulator, then auto-root + spoof (verified) + Frida hooks, hands-free'}">${busy === 'launching' ? '⏳ Launching…' : (failed ? '↻ Retry launch' : '🚀 Launch')}</button>
                    ${orphaned || device.stop_error || device.launch_blocked_by_leftover
                        ? `<button class="btn btn-danger btn-sm" data-action="kill" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="${escapeAttr(device.stop_error || device.launch_blocked_by_leftover || 'Kill anything the closed emulator left behind, then free its ports')}">${busy === 'killing' ? '⏳ Killing…' : '🔪 Kill device'}</button>`
                        : ''}
                `}
                <button class="btn btn-secondary btn-sm" data-action="details" data-device="${nameAttr}" title="Identity, root/spoof/hook status, verify report &amp; emulator log">📋 Details</button>
                <button class="btn btn-icon btn-icon-danger btn-sm" data-action="delete" data-device="${nameAttr}" ${isDisabled ? 'aria-disabled="true"' : ''} title="Delete this device and its AVD" aria-label="Delete ${nameAttr}">🗑️</button>
            </div>
        </div>
        `;
    }).join('');

    updateStats();
    // A card can be "stopping" because *another* browser/CLI started the
    // teardown: the elapsed counter must still tick. Started here, after the
    // cards exist, so the first paint lands on the real element.
    if (devices.some(d => d.stopping)) startStopTicker();
}

function clearDeviceFilters() {
    const searchInput = document.getElementById('deviceSearch');
    if (searchInput) searchInput.value = '';
    deviceSearchQuery = '';
    setDeviceFilter('all');
}

function updateStats() {
    ensureBootPolling();
    document.getElementById('totalDevices').textContent = devices.length;
    const running = devices.filter(d => d.running);
    document.getElementById('runningDevices').textContent = running.length;
    // Honest count: only devices whose hook chain actually completed.
    document.getElementById('protectedDevices').textContent =
        devices.filter(d => d.running && d.hooks_applied === true).length;

    // Keep the Device Spoofing status card synchronized with live spoof reports
    const card = document.getElementById('spoofStatus');
    if (card) {
        const indicator = card.querySelector('.status-indicator');
        const text = card.querySelector('.status-text');
        const starting = devices.some(d => d.starting);
        const reported = running.filter(d => d.spoof_report && d.spoof_report.verified);
        if (starting) {
            indicator.className = 'status-indicator warning';
            text.textContent = 'Applying spoof…';
        } else if (reported.length) {
            let totalVerified = 0;
            let totalFailed = 0;
            for (const d of reported) {
                totalVerified += Object.keys(d.spoof_report.verified || {}).length;
                totalFailed += (d.spoof_report.failed || []).length;
            }
            const total = totalVerified + totalFailed;
            if (totalFailed === 0 && total > 0) {
                indicator.className = 'status-indicator connected';
                text.textContent = `Verified (${totalVerified}/${total} props)`;
            } else {
                indicator.className = 'status-indicator warning';
                text.textContent = `Incomplete (${totalVerified}/${total} props)`;
            }
        } else if (running.length) {
            indicator.className = 'status-indicator warning';
            text.textContent = 'Running (not verified yet)';
        } else {
            indicator.className = 'status-indicator disconnected';
            text.textContent = 'Ready';
        }
    }
}

// =========================================
// MODAL FUNCTIONS
// =========================================

function showCreateDialog() {
    document.getElementById('cameraFront').value = cameraDefaults.front || 'emulated';
    document.getElementById('cameraBack').value = cameraDefaults.back || 'virtualscene';
    const autoRoot = document.getElementById('autoRoot');
    if (autoRoot) autoRoot.checked = autoRootDefault;
    loadSystemImages().then(updateImageVariantHint);
    document.getElementById('createModal').classList.add('active');
    setTimeout(() => {
        const nameInput = document.getElementById('deviceName');
        if (nameInput) nameInput.focus();
    }, 60);
}

// ---- Custom system-image import (folder containing system.img) ----

function showImageImport() {
    const box = document.getElementById('imageImportBox');
    const shown = box.style.display !== 'none';
    box.style.display = shown ? 'none' : 'block';
    if (!shown) {
        const versionSel = document.getElementById('importImageVersion');
        if (versionSel && !versionSel.options.length) {
            const androidSel = document.getElementById('androidVersion');
            for (const opt of androidSel.options) {
                versionSel.appendChild(new Option(opt.textContent, opt.value));
            }
        }
    }
}

async function pickImageFolder() {
    try {
        const response = await fetch('/api/system-images/pick-folder', { method: 'POST' });
        const data = await response.json();
        if (data.success && data.path) {
            document.getElementById('importImagePath').value = data.path;
        } else if (data.error && !/no folder selected/i.test(data.error)) {
            showToast(data.error, 'error');
        }
    } catch (e) {
        showToast('Folder picker failed — paste the path manually', 'error');
    }
}

// Android version key -> API level (matches config.ANDROID_VERSIONS).
const VERSION_TO_API = { '15': 35, '14': 34, '13': 33, '12': 31, '11': 30, '10': 29, '9': 28 };

async function importImage() {
    const path = document.getElementById('importImagePath').value.trim();
    const version = document.getElementById('importImageVersion').value;
    const tag = document.getElementById('importImageTag').value;
    const goBtn = document.getElementById('importImageGo');
    if (!path) {
        showToast('Pick (or paste) the folder containing system.img', 'error');
        return;
    }
    const apiLevel = VERSION_TO_API[version];
    if (!apiLevel) {
        showToast('Pick the Android version this image matches', 'error');
        return;
    }
    goBtn.disabled = true;
    goBtn.textContent = 'Copying… (can be GBs)';
    showToast('Importing image — a 3–5 GB copy can take a while', 'info');
    try {
        const response = await fetch('/api/system-images/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                source_dir: path,
                api_level: apiLevel,
                tag: tag,
                abi: 'x86_64'
            })
        });
        const data = await response.json();
        if (data.success) {
            showToast(data.message || 'Image imported', 'success');
            hideImageImport();
            await loadSystemImages();
            const select = document.getElementById('imageVariant');
            select.value = 'pkg:' + data.package;
            updateImageVariantHint();
        } else {
            showToast(data.error || 'Import failed', 'error');
        }
    } catch (e) {
        showToast('Import request failed', 'error');
    }
    goBtn.disabled = false;
    goBtn.textContent = 'Import';
}

function hideImageImport() {
    const box = document.getElementById('imageImportBox');
    if (box) box.style.display = 'none';
}

function hideCreateDialog() {
    document.getElementById('createModal').classList.remove('active');
}

function hideDetailsModal() {
    document.getElementById('detailsModal').classList.remove('active');
}

function showHelp() {
    const modal = document.getElementById('helpModal');
    if (modal) modal.classList.add('active');
}

function hideHelp() {
    const modal = document.getElementById('helpModal');
    if (modal) modal.classList.remove('active');
}

let sdkInstallPoller = null;

async function showSettings() {
    document.getElementById('settingsModal').classList.add('active');
    await loadSettings();
    await loadAdbStatus();
}

function hideSettings() {
    document.getElementById('settingsModal').classList.remove('active');
    if (sdkInstallPoller) {
        clearInterval(sdkInstallPoller);
        sdkInstallPoller = null;
    }
}

async function loadSettings() {
    const hint = document.getElementById('sdkPathHint');
    try {
        const response = await fetch('/api/settings');
        const data = await response.json();

        const input = document.getElementById('sdkPathInput');
        if (data.sdk_root) {
            input.value = data.sdk_root;
        }

        const missing = [];
        if (!data.emulator_found) missing.push('emulator');
        if (!data.adb_found) missing.push('adb');
        if (!data.avdmanager_found) missing.push('avdmanager');

        if (missing.length === 0) {
            hint.className = 'hint ok';
            hint.textContent = `SDK ready (${data.sdk_root_source}). AVDs: ${(data.avds || []).length}`;
        } else if (data.sdk_root) {
            hint.className = 'hint warn';
            hint.textContent = `SDK found (${data.sdk_root_source}) but missing: ${missing.join(', ')}. Use Install below.`;
        } else {
            hint.className = 'hint warn';
            hint.textContent = 'No SDK selected yet. Click Browse… and pick your Android SDK folder.';
        }

        const versionSelect = document.getElementById('sdkInstallVersion');
        if (versionSelect.options.length === 0) {
            const vres = await fetch('/api/android-versions');
            const versions = await vres.json();
            versionSelect.innerHTML = '';
            for (const v of versions) {
                const option = document.createElement('option');
                option.value = v.version;
                option.textContent = `Android ${v.version} (API ${v.api})${v.installed ? ' ✓ installed' : ''}`;
                if (v.installed) option.selected = true;
                versionSelect.appendChild(option);
            }
        }

        const desktopHint = document.getElementById('desktopHint');
        desktopHint.className = 'hint';
        if (data.desktop_mode) {
            desktopHint.textContent = 'Running as a desktop app window.';
        } else if (data.desktop_available) {
            desktopHint.textContent = 'Desktop window available — start with "python main.py gui --desktop" (or START.bat on Windows).';
        } else {
            desktopHint.textContent = 'Browser mode. For a standalone app window run "pip install pywebview" then "python main.py gui --desktop" (START.bat does it for you on Windows).';
        }

        // Default cameras (saved in Settings, used for new devices)
        const savedCameras = (data.settings) || {};
        if (savedCameras.camera_front) cameraDefaults.front = savedCameras.camera_front;
        if (savedCameras.camera_back) cameraDefaults.back = savedCameras.camera_back;
        const settingsFront = document.getElementById('settingsCameraFront');
        const settingsBack = document.getElementById('settingsCameraBack');
        if (settingsFront) settingsFront.value = cameraDefaults.front;
        if (settingsBack) settingsBack.value = cameraDefaults.back;

        // Auto-root default (saved in Settings, used for new devices)
        if (typeof savedCameras.auto_root === 'boolean') {
            autoRootDefault = savedCameras.auto_root;
        }
        const settingsAutoRoot = document.getElementById('settingsAutoRoot');
        if (settingsAutoRoot) settingsAutoRoot.checked = autoRootDefault;
    } catch (error) {
        hint.className = 'hint warn';
        hint.textContent = 'Could not load settings: ' + error;
    }
}

async function saveAutoRoot() {
    const btn = document.getElementById('saveAutoRootBtn');
    const enabled = document.getElementById('settingsAutoRoot').checked;

    btn.disabled = true;
    try {
        const response = await fetch('/api/settings/auto-root', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ auto_root: enabled })
        });
        const data = await response.json();

        if (data.success) {
            autoRootDefault = enabled;
            showToast(data.message || 'Auto-root setting saved', 'success');
        } else {
            showToast(data.error || 'Failed to save auto-root setting', 'error');
        }
    } catch (error) {
        showToast('Failed to save auto-root setting', 'error');
    }
    btn.disabled = false;
}

function useWebcamForBothSettings() {
    document.getElementById('settingsCameraFront').value = 'webcam0';
    document.getElementById('settingsCameraBack').value = 'webcam0';
    showToast('Both cameras set to webcam0 — click "Save defaults"', 'info');
}

async function saveCameraDefaults() {
    const btn = document.getElementById('saveCameraDefaultsBtn');
    const front = document.getElementById('settingsCameraFront').value.trim();
    const back = document.getElementById('settingsCameraBack').value.trim();

    btn.disabled = true;
    try {
        const response = await fetch('/api/settings/cameras', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ camera_front: front, camera_back: back })
        });
        const data = await response.json();

        if (data.success) {
            cameraDefaults = { front: data.camera_front, back: data.camera_back };
            showToast(data.message || 'Default cameras saved', 'success');
        } else {
            showToast(data.error || 'Failed to save camera defaults', 'error');
        }
    } catch (error) {
        showToast('Failed to save camera defaults', 'error');
    }
    btn.disabled = false;
}

async function browseSdkFolder() {
    showToast('Opening folder picker…', 'info');
    try {
        const response = await fetch('/api/settings/pick-sdk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await response.json();
        if (data.success && data.path) {
            document.getElementById('sdkPathInput').value = data.path;
            showToast('Folder selected — click Save', 'success');
        } else {
            showToast(data.error || 'No folder selected', 'error');
        }
    } catch (error) {
        showToast('Could not open the folder picker', 'error');
    }
}

async function saveSdkPath() {
    const path = document.getElementById('sdkPathInput').value.trim();
    if (!path) {
        showToast('Enter or browse to your Android SDK folder', 'error');
        return;
    }
    try {
        const response = await fetch('/api/settings/sdk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path })
        });
        const data = await response.json();
        if (data.success) {
            showToast('SDK folder saved', 'success');
            await loadSettings();
            await refreshStatus();
        } else {
            showToast(data.error || 'Invalid SDK folder', 'error');
        }
    } catch (error) {
        showToast('Failed to save the SDK folder', 'error');
    }
}

async function installSdkComponents() {
    const versionSelect = document.getElementById('sdkInstallVersion');
    const log = document.getElementById('sdkInstallLog');
    const button = document.getElementById('sdkInstallBtn');
    const path = document.getElementById('sdkPathInput').value.trim();

    if (!path) {
        showToast('Pick your Android SDK folder first', 'error');
        return;
    }

    log.classList.add('visible');
    log.textContent = 'Starting installation…';
    button.disabled = true;

    try {
        const response = await fetch('/api/sdk/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ android_version: versionSelect.value, path })
        });
        const data = await response.json();
        if (!data.success) {
            showToast(data.error || 'Installation failed to start', 'error');
            button.disabled = false;
            return;
        }
    } catch (error) {
        showToast('Installation failed to start', 'error');
        button.disabled = false;
        return;
    }

    if (sdkInstallPoller) clearInterval(sdkInstallPoller);
    sdkInstallPoller = setInterval(async () => {
        try {
            const response = await fetch('/api/sdk/install/status');
            const status = await response.json();
            log.textContent = status.log || 'Working…';
            log.scrollTop = log.scrollHeight;
            if (!status.running) {
                clearInterval(sdkInstallPoller);
                sdkInstallPoller = null;
                button.disabled = false;
                if (status.error) {
                    showToast('Install finished with errors', 'error');
                } else {
                    showToast('SDK components installed', 'success');
                }
                await loadSettings();
                await refreshStatus();
            }
        } catch (error) {
            clearInterval(sdkInstallPoller);
            sdkInstallPoller = null;
            button.disabled = false;
        }
    }, 1500);
}

// =========================================
// TOAST NOTIFICATIONS
// =========================================

function showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    // One bug used to paint a wall of identical toasts (twelve clicks, twelve
    // copies), hiding the rest of the UI without adding information. Collapse
    // repeats into a single toast with a count.
    const key = `${type}\u0000${String(message ?? '')}`;
    const existing = container.querySelector(`[data-toast-key="${CSS.escape(key)}"]`);
    if (existing) {
        const countEl = existing.querySelector('.toast-count');
        const n = (parseInt(countEl?.dataset.count || '1', 10) || 1) + 1;
        countEl.dataset.count = String(n);
        countEl.textContent = `×${n}`;
        container.appendChild(existing); // move it to the bottom
        return;
    }

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.dataset.toastKey = key;

    const icons = {
        success: '✅',
        error: '❌',
        warning: '⚠️',
        info: 'ℹ️'
    };

    const iconSpan = document.createElement('span');
    iconSpan.className = 'toast-icon';
    iconSpan.textContent = icons[type] || icons.info;

    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-msg';
    msgSpan.textContent = String(message ?? '');

    toast.appendChild(iconSpan);
    toast.appendChild(msgSpan);

    const countSpan = document.createElement('span');
    countSpan.className = 'toast-count';
    countSpan.dataset.count = '1';
    toast.appendChild(countSpan);

    // Click a toast to dismiss it immediately
    toast.addEventListener('click', () => toast.remove());

    container.appendChild(toast);

    const duration = type === 'error' ? 12000 : (type === 'warning' ? 6000 : 3400);
    setTimeout(() => {
        if (!toast.isConnected) return;
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(24px)';
        toast.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
        setTimeout(() => toast.remove(), 260);
    }, duration);
}

// =========================================
// MODAL BACKDROP & KEYBOARD SHORTCUTS
// =========================================

document.querySelectorAll('.modal').forEach(modal => {
    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            modal.classList.remove('active');
            if (modal.id === 'settingsModal' && sdkInstallPoller) {
                clearInterval(sdkInstallPoller);
                sdkInstallPoller = null;
            }
        }
    });
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal.active').forEach(modal => {
            modal.classList.remove('active');
        });
        if (sdkInstallPoller) {
            clearInterval(sdkInstallPoller);
            sdkInstallPoller = null;
        }
        return;
    }

    // Ignore shortcuts while typing in any input/select/textarea or with modifiers
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey) {
        return;
    }

    // Ignore shortcuts if a modal is already open
    if (document.querySelector('.modal.active')) {
        return;
    }

    if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        showCreateDialog();
    } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        manualRefresh();
    } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        showSettings();
    } else if (e.key === '?') {
        e.preventDefault();
        showHelp();
    }
});
