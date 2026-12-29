/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Type definitions for plugin config and device context.
 */
import type { PlatformConfig } from 'homebridge';
import type { SourceId } from '../api/sources';
/**
 * Minimal logger surface shared by the TCP client. Any subset of methods may
 * be provided; the Homebridge `Logging` object satisfies it.
 */
export interface PluginLogger {
    debug?: (message: string) => void;
    info?: (message: string) => void;
    warn?: (message: string) => void;
    error?: (message: string) => void;
}
/** Supported HomeKit accessory kinds exposed by this platform. */
export type AccessoryKind = 'power' | 'volumePreset' | 'sourcePreset';
/**
 * Narrow an unknown value to an {@link AccessoryKind}.
 *
 * Shared so config validation and cache validation cannot drift apart; the
 * exhaustive `switch` in the platform will not catch a missed update here,
 * because these narrow from `unknown`.
 */
export declare function isAccessoryKind(value: unknown): value is AccessoryKind;
/**
 * One entry in the platform `accessories` array, as documented for users.
 *
 * Describes the shape only. `validateConfig` reads `config.json` as unknown
 * data and is what decides which fields count, so a field added here does
 * nothing until the validator reads it.
 */
export interface ConcertAccessoryConfig {
    /** HomeKit accessory kind. */
    type: AccessoryKind;
    /** HomeKit display name. */
    name: string;
    /** Zone number (1 = master, 2 = zone 2). Defaults to 1. */
    zone?: number;
    /**
     * Target volume level (0–99) for `volumePreset` accessories.
     * Required when `type` is `volumePreset`; ignored otherwise.
     */
    volume?: number;
    /**
     * Target input for `sourcePreset` accessories (`cd`, `CD`, `bd`, …).
     * Required when `type` is `sourcePreset`; ignored otherwise.
     */
    source?: string;
}
/**
 * The full plugin configuration block as it appears in the Homebridge
 * `config.json` platforms array.
 *
 * Like {@link ConcertAccessoryConfig}, this documents the shape; the plugin
 * itself uses the `ValidatedConfig` that `validateConfig` returns.
 */
export interface ConcertPlatformConfig extends PlatformConfig {
    /** Hostname or IP address of the AudioControl Concert receiver. */
    host: string;
    /** TCP control port. Defaults to 50000. */
    port?: number;
    /** Model string shown in Accessory Information. */
    model?: string;
    /** HomeKit switches to expose for this receiver. */
    accessories: ConcertAccessoryConfig[];
    options?: {
        /** Polling interval in seconds for accessory state. */
        refreshRate?: number;
        /**
         * Write receiver-offline to the homebridge-pagerduty signal store.
         * Off until set. This plugin does not read the store back.
         */
        pagerdutySignals?: boolean;
    };
}
/** Fields every validated accessory has. */
interface ResolvedAccessoryBase {
    /** HomeKit display name, trimmed. */
    name: string;
    /** Zone 1 (main) or 2. */
    zone: number;
}
/**
 * A validated accessory ready for UUID generation and handler construction.
 *
 * A union keyed on `kind`, so a volume preset always has its level and a source
 * preset always has its input, and code that switches on `kind` gets them typed.
 */
export type ResolvedAccessory = (ResolvedAccessoryBase & {
    kind: 'power';
}) | (ResolvedAccessoryBase & {
    kind: 'volumePreset';
    volume: number;
}) | (ResolvedAccessoryBase & {
    kind: 'sourcePreset';
    source: SourceId;
});
/**
 * Persisted accessory context for a configured receiver switch.
 *
 * Written to Homebridge's on-disk accessory cache, so it may be read back by a
 * different plugin version and must be validated rather than asserted.
 */
export interface AccessoryContext {
    kind: AccessoryKind;
    host: string;
    port: number;
    zone: number;
    model: string;
    /**
     * Stable opaque HomeKit SerialNumber. Generated once and persisted in the
     * Homebridge cache so host/IP changes do not rewrite Accessory Information.
     */
    serialNumber: string;
    /** Present when `kind` is `volumePreset`. */
    volume?: number;
    /**
     * Present when `kind` is `sourcePreset`. Kept as the string the cache holds;
     * the source preset handler resolves it and rejects one it does not know.
     */
    source?: string;
    /**
     * True when this accessory's UUID predates the current identity scheme.
     *
     * A HAP accessory UUID is immutable, so an adopted accessory keeps its old
     * address-derived UUID for good and is re-adopted on every launch. This marker
     * records that the adoption is already known, so it is announced once instead
     * of on every restart.
     */
    adoptedLegacyUuid?: boolean;
}
/**
 * Why a refresh is happening.
 *
 * `poll` is the scheduled timer sweep: a failure there is real news. `post-set`
 * is every other re-read: after a write, when HomeKit reads a switch, and when
 * the receiver announces a change. The receiver is often still waking then, so
 * a failure proves nothing, unless a scheduled poll joins that walk.
 */
export type RefreshReason = 'poll' | 'post-set';
/** Common surface for platform-polled accessory handlers. */
export interface RefreshableAccessory {
    refresh(reason?: RefreshReason): Promise<void>;
    /** Count a failure of the walk that just ended as one of a scheduled poll. */
    countAsPoll(): void;
}
export {};
//# sourceMappingURL=index.d.ts.map