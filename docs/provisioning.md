# Controller provisioning

The NixOS module runs provisioning inside `mqtt-controller.service` on a separate MQTT connection. Startup reconciles names, descriptions, groups, memberships and device options against Nix, then scans the configured scenes. Neither is awaited by the live automation loop. A failed stage is shown in **Maintenance → Provisioning** and logged by `mqtt-controller.service`; it does not restart the controller. The standalone `provision` subcommand is for non-scene recovery only; stop the daemon before using it. It no longer rewrites scene tables. Its explicit `--force-options` and `--prune` recovery options still apply to non-scene settings.

## Device results

**Maintenance → Provisioning** shows one row per configured device. Use **Needs attention** or combine name, room, type, and result filters. Expand a row to see which settings matched bridge evidence, which the bridge acknowledged, and which commands were submitted without verification. An incomplete run leaves checks it did not reach marked **Not checked**. This is provisioning evidence, not live power or availability; raw device-option values are not exposed.

Bulbs also show stored-scene results under their row, keyed by group, endpoint and scene number. A scoped scan refreshes that group's display results and leaves the other groups' prior results visible with their check times. These results live in memory and reset on controller restart.

## Scene support and permissions

Enable `smind.services.mqtt-controller.provisioning.sceneReadback` when the same NixOS host runs Zigbee2MQTT 2.14.3 or 2.14.4. This applies the [read-only bridge patch](../nix/zigbee2mqtt-scene-readback.md). A stock bridge does not return the `Enhanced View Scene` reply to MQTT. Its group/device inventory and optimistic state messages are not evidence of what a bulb stores. An unsupported or unresponsive bridge leaves scene readback unavailable and does not trigger a write.

By default the dashboard is status-only. For a dashboard reachable only by trusted clients, set `smind.services.mqtt-controller.provisioning.trustedNetwork = true` to run jobs without a key. Anyone who can reach the dashboard can then initiate provisioning, so do not expose that listener to untrusted clients. Scene repairs still require a reviewed scan and explicit approval.

Alternatively, set `smind.services.mqtt-controller.provisioning.adminKeyFile` to a runtime secret file (32–128 random URL-safe ASCII characters). The daemon receives it as a systemd credential. Start jobs through trusted HTTPS or a loopback tunnel; the admin key is sent only in the authorization header and is not saved by the dashboard.

## Scan, review, repair

1. Select all lighting groups or one group, then click **Scan**. The controller reads the scene table for each configured member, keyed by bulb IEEE address, endpoint, group ID, and scene ID. The dashboard counts classified entries out of the scan plan and shows the scene being read. Scan does not recall a scene or change the light state.
2. A matching entry is skipped. A known mismatch or an explicit device `NOT_FOUND` can be selected. A timeout, unsupported readback, bad reply, or unconfirmed group membership cannot. Color temperature is compared using the raw XY coordinates the converter writes. Differences of up to 16 counts per axis (less than 0.00025 in normalized XY) are treated as equivalent, to allow for bulb round-trip rounding. Power, brightness and transitions in Zigbee protocol units still match exactly. Scene labels in Zigbee2MQTT are metadata, not on-bulb fields this comparison owns.
3. Select entries under their bulbs. Only the latest successful scan can authorize a repair. Table filters do not change scan scope or selection; **Review repairs** lists every selected group, endpoint and scene, including rows hidden by filters. Apply consumes that scan revision. The worker skips entries whose compared values changed, and targets only the selected endpoints, not the group. It reads again after the write; **Verified** means the bulb responded with matching managed fields. It does not mean someone observed the light turn on.

Repair replaces the whole selected scene entry, not just the fields shown. It does not preserve unmanaged extensions on that entry. The stock targeted `scene_add` converter removes an entry before adding it. A failure during repair can leave the entry missing; write attempts without matching readback are shown as **Not verified**, and are not automatically repeated. Run another scan before any subsequent repair. No automatic scene writes or group pruning occur on startup.
