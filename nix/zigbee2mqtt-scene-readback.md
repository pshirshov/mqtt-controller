# Zigbee2MQTT scene readback patch

`zigbee2mqtt-scene-readback.patch` applies with `patch -p1` to Zigbee2MQTT **2.14.3** and **2.14.4**, with their respective lockfile-pinned dependencies. It adds only the read-only `bridge/request/device/scene/view` bridge request. Send `{ "probe": true, "transaction": "…" }` to check support without an endpoint lookup or Zigbee traffic. The response has the normal `status: "ok"` and transaction fields, with `data: { "scene_view_version": 1 }`.

The read path checks the addressed device endpoint, requests Enhanced View, and uses standard View only after an explicit unsupported-command response. A matching Scenes `NOT_FOUND` response is the only result that reports `missing`. Normalized XY values are the raw Zigbee u16 coordinates. Expected state projects only configured fields and uses the same cached endpoint color-temperature limits, CIE conversion, and quantization as stock `scene_add`. Standard View reports seconds; the patch converts these to deciseconds and treats an observation outside the u16 decisecond range as unavailable rather than truncating it.

The bridge waits at most two seconds per command (four seconds if standard View is needed). Herdsman does not cancel a command already queued by the radio adapter when the bridge deadline expires; such a command remains read-only and cannot trigger a late fallback.

## Offline verification

Run in an extracted source tree of either supported Zigbee2MQTT version, with `PATCH` set to the absolute path of this repository's patch:

```sh
patch --dry-run -p1 < "$PATCH"
patch -p1 < "$PATCH"
pnpm install --frozen-lockfile --ignore-scripts  # Fetch tooling and dependencies once
pnpm run build
pnpm exec biome check --error-on-warnings lib/types/api.ts lib/zigbee.ts lib/extension/bridge.ts lib/util/sceneView.ts test/extensions/sceneView.test.ts
pnpm test test/extensions/sceneView.test.ts test/extensions/bridge.test.ts
```

The contract tests pass byte fixtures through Herdsman's real ZCL decoder and call Bridge with handwritten MQTT and endpoint dummies. They cover transaction/probe behavior, exact endpoint and tuple routing, color quantization and omission, matching NOT_FOUND, explicitly unsupported commands, transport failures, malformed frames, and deadlines. These are offline checks; physical device and coordinator behavior has not been verified.
