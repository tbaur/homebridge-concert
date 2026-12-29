/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Homebridge dynamic platform for AudioControl Concert XR receivers.
 */
import type { API, Characteristic as CharacteristicClass, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service as ServiceClass } from 'homebridge';
/**
 * Registers configured Switch accessories for a Concert receiver and polls
 * their state on a shared timer.
 */
export default class ConcertPlatform implements DynamicPlatformPlugin {
    readonly log: Logging;
    readonly api: API;
    readonly Service: typeof ServiceClass;
    readonly Characteristic: typeof CharacteristicClass;
    readonly accessories: PlatformAccessory[];
    /** Absent when validation failed; the platform then stays inert. */
    private readonly config?;
    /** Polled first so presets see a fresh power state before deciding to skip. */
    private readonly powerHandlers;
    /**
     * Zones that have presets but no working power switch. Their power is read
     * once per walk so the presets can tell standby from a failed query.
     */
    private powerCheckZones;
    /** Volume/source presets, polled together so same-zone queries coalesce. */
    private readonly presetHandlers;
    private client?;
    private pollTimer?;
    /** In-flight shared poll; overlapping timer ticks join/skip instead of stacking. */
    private refreshAllInFlight?;
    /** Reason governing the in-flight walk; a joining poll upgrades it. */
    private refreshAllReason;
    /** When the last walk over the accessories began. Epoch milliseconds. */
    private lastRefreshAt;
    /** Waits for the receiver to stop announcing changes. */
    private announcedTimer?;
    /** Follows up a HomeKit read that came too soon after the last walk. */
    private readTimer?;
    /** A post-set refresh arrived mid-walk and needs a pass of its own. */
    private refreshAgainWhenDone;
    private stopped;
    /** True when startup validation failed; the platform stays inert. */
    private disabled;
    /** True when another Concert platform already runs on this Homebridge. */
    private readonly duplicate;
    /** Absent unless options.pagerdutySignals is on. Nothing touches the store while it is absent. */
    private signals?;
    /**
     * @param config - Whatever Homebridge read from `config.json`. Typed as the
     *   generic `PlatformConfig` because a narrower parameter type does not
     *   satisfy Homebridge's `PlatformPluginConstructor`. It is handed to
     *   `validateConfig` as unknown data and never used directly.
     */
    constructor(log: Logging, config: PlatformConfig, api: API);
    /**
     * Restore a cached accessory from disk. Handlers are attached later during
     * discovery so we only keep a reference here.
     */
    configureAccessory(accessory: PlatformAccessory): void;
    /** Stop the poll timer, release client resources, and mark the platform stopped. */
    private stopPolling;
    /**
     * Explain that cached accessories are present but unusable.
     *
     * They are deliberately left registered: unregistering makes HomeKit discard
     * room assignments, scene membership, and automations, which the user cannot
     * recover by fixing the config. Leaving them registered means they report
     * "No Response" until the configuration is valid again.
     */
    private reportInactiveAccessories;
    /** Make every known accessory read as "No Response". One that fails does not stop the rest. */
    private markAllUnavailable;
    /**
     * Create or update Switch accessories for each configured entry and start
     * polling their state.
     */
    private discoverDevices;
    /**
     * Pair each configured accessory with the cached accessory it should reuse.
     *
     * Exact UUID matches are claimed first, then any remaining entry falls back to
     * the identity recorded in the cached context. That fallback is a migration
     * path: UUIDs used to be seeded with `host:port`, so an accessory cached by an
     * earlier version has a different UUID for the same switch. Adopting it keeps
     * the user's room assignment, scenes, and automations across the upgrade
     * instead of silently replacing every switch.
     */
    private pairWithCached;
    /**
     * Register a new accessory or bring a cached one up to date.
     *
     * @param target - Current receiver address and model from config
     * @param existing - Cached accessory this entry was paired with, if any
     * @returns the live PlatformAccessory for this configured entry
     */
    private syncAccessory;
    /**
     * Make an accessory read as "No Response" in the Home app.
     *
     * An accessory with no handler still answers reads: HAP falls back to the value
     * deserialized from its cache (`Characteristic.handleGetRequest`), so the switch
     * would show a stale state that an automation could act on. Handlers that fail
     * turn that into an honest no-response.
     */
    private markAccessoryUnavailable;
    private createHandler;
    /**
     * Stable HomeKit identity for a configured accessory.
     *
     * Deliberately excludes host and port. Seeding the UUID with the address meant
     * a DHCP lease change produced entirely new accessories, so `removeStaleAccessories`
     * unregistered the old ones and the user lost every room assignment, scene, and
     * automation — for a receiver that had simply moved. Identity is what the switch
     * *does*; the address is configuration.
     */
    private uuidFor;
    /**
     * Sync the accessory display name onto the PlatformAccessory wrapper and the
     * underlying HAP accessory. Assigning `displayName` alone does not update what
     * Homebridge serializes / publishes after cache restore, which is why this
     * goes through `updateDisplayName`.
     */
    private applyAccessoryDisplayName;
    /**
     * Note when a cached accessory's receiver address has changed.
     *
     * The previous target is the only reason the cache records host and port; a
     * DHCP lease that moved is a common cause of "everything stopped working".
     */
    private logHostChange;
    /** Unregister cached accessories that are no longer in the configured set. */
    private removeStaleAccessories;
    private startPolling;
    /**
     * Re-read every accessory now.
     *
     * Called after a successful set, because one accessory's write changes what
     * its siblings should report: only one volume level or input can be active,
     * and a preset set implies the receiver is awake.
     */
    requestRefresh(): void;
    /**
     * HomeKit is reading a switch, so re-read the receiver, now or as soon as
     * the last walk is {@link READ_REFRESH_GAP_MS} ago.
     *
     * The scheduled poll can be 90 seconds behind someone's use of the remote.
     * HomeKit reads every switch when the Home app is opened, so this corrects
     * the tiles before they are tapped. The read itself does not wait for it.
     */
    refreshOnRead(): void;
    /** Re-read the receiver once it has stopped announcing changes. */
    private refreshWhenQuiet;
    /**
     * Kick off a refresh without awaiting it.
     *
     * An unhandled rejection here would terminate the whole Homebridge process
     * under Node's default `--unhandled-rejections=throw`, so the promise always
     * gets a handler.
     */
    private startRefreshAll;
    /**
     * Refresh power first, then the presets. Power is awaited so presets see an
     * updated last-known power state before deciding whether to skip.
     *
     * Single-flight: a timer tick that fires while a previous refresh is still
     * running joins that promise instead of starting a second walk (important when
     * refreshRate is low and a standby timeout makes one tick last several seconds).
     */
    private refreshAll;
    private runRefreshAll;
    /**
     * Read power for a zone that has presets but no power switch.
     *
     * A preset reports Off in standby only when the client knows the zone is in
     * standby. With no power switch nothing else reads it, so the preset queries
     * would get `0x85` in standby, warn on every poll, and end at No Response.
     * The result lands in the client's last-known power state; a failure here is
     * left for the presets' own polls to report.
     */
    private checkPower;
    /**
     * Refresh one handler; a handler that throws must not abort the whole walk.
     *
     * The reason is read here rather than passed down so a poll that coalesced onto
     * an in-flight walk still gets poll-strength failure reporting.
     */
    private refreshOne;
}
//# sourceMappingURL=platform.d.ts.map