/**
 * Optional phone-like camera metadata for hooked applications.
 * Actual camera sources and supported capture sizes belong to the emulator
 * and webcam. Never fabricate camera IDs, stream configurations or hardware
 * support levels, and never set camera parameters during Camera.open().
 * Metadata overrides are best effort and may be unavailable on Android builds.
 */

function _installCameraHooks() {
    if (typeof Java === "undefined" || !Java.available) return;

    Java.perform(function () {
        var id = (typeof deviceIdentity !== "undefined" && deviceIdentity) ? deviceIdentity : {};
        var cams = id.cameras || {};
        var back = cams.back;
        var front = cams.front;
        if (!back || !front) {
            console.log("[AntiDetect] Camera specs missing - skipping camera hooks");
            return;
        }

        // Camera2 LENS_FACING values: 0 = back, 1 = front.
        var specFor = { back: back, front: front };

        // ---------------------------------------------------------------
        // Camera2 static metadata
        // ---------------------------------------------------------------
        try {
            var Characteristic = Java.use("android.hardware.camera2.CameraCharacteristics");

            // The overloaded getCameraCharacteristics(key) is the single point
            // every camera2 lookup goes through.
            var manager = Java.use("android.hardware.camera2.CameraManager");
            manager.getCameraCharacteristics.overload("java.lang.String")
                .implementation = function (cameraId) {
                    var ch = this.getCameraCharacteristics(cameraId);
                    try {
                        var key = Characteristic.LENS_FACING;
                        var facingVal = ch.get(key);
                        if (facingVal === null || facingVal === undefined) return ch;
                        var facingNumber = Number(facingVal);
                        if (facingNumber !== 0 && facingNumber !== 1) return ch;
                        var facing = facingNumber === 1 ? "front" : "back";
                        var spec = specFor[facing];

                        // Patch the map contents one key at a time.
                        try {
                            var kset = ch.getKeys();
                            var it = kset.iterator();
                            while (it.hasNext()) {
                                var k = it.next();
                                var kname = null;
                                try { kname = k.getName(); } catch (e) { kname = null; }
                                if (!kname) continue;

                                if (kname === "android.sensor.info.serialNumber" && spec.serial) {
                                    ch.setKeyValue(k, Java.use("java.lang.String").$new(spec.serial));
                                }
                            }
                        } catch (e) { }

                        // SENSOR_INFO_TIMESTAMP_SOURCE / per-id device id (a
                        // distinct "camera device" name per facing).
                        try {
                            var devKey = null;
                            var kset2 = ch.getKeys();
                            var it2 = kset2.iterator();
                            while (it2.hasNext()) {
                                var k2 = it2.next();
                                if (k2.getName() === "android.info.deviceId") {
                                    devKey = k2;
                                    break;
                                }
                            }
                            if (devKey) {
                                ch.setKeyValue(devKey, Java.use("java.lang.String").$new(
                                    (id.brand || "device") + "-" + facing + "-" + spec.serial));
                            }
                        } catch (e) { }
                    } catch (e) { }
                    return ch;
                };
            console.log("[AntiDetect] Camera2 metadata override attempted (availability depends on Android)");

        } catch (e) {
            console.log("[AntiDetect] Camera2 hooks skipped: " + e);
        }

        console.log("[AntiDetect] Camera metadata hooks installed; capture capabilities remain native");
    });
}

if (typeof setImmediate === "function") {
    setImmediate(_installCameraHooks);
} else {
    _installCameraHooks();
}
