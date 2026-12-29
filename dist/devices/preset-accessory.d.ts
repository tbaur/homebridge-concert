/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared behavior for "preset" switches (volume level, input
 * source): On means the zone already matches the configured target, setting On
 * applies it, and setting Off changes nothing on the receiver.
 */
import type { CharacteristicValue } from 'homebridge';
import { type WriteIntent } from '../api';
import { SwitchAccessory } from './switch-accessory';
export declare abstract class PresetSwitchAccessory extends SwitchAccessory {
    /** In-flight On write so HomeKit write storms share one command. */
    private setInFlight?;
    /** The intent of this switch's newest On, which may be finishing in the background. */
    private lastIntent?;
    /** Pending “still not ready” info log; cleared if the wake finishes first. */
    private wakeNotReadyLogTimer?;
    /** Human-readable target, used in the `SET …` log line. */
    protected abstract get targetLabel(): string;
    /** What this preset polls (`volume`, `source`), used in skip logs. */
    protected abstract get presetKind(): string;
    /**
     * Start a write of this preset's kind on its zone.
     *
     * Any other preset of the same kind on the zone is superseded, so two scenes
     * fired during a cold boot end on the one fired last.
     */
    protected abstract beginPresetWrite(): WriteIntent;
    /** One bounded attempt, sized to answer inside HAP's write budget. */
    protected abstract applyPresetNow(timeoutMs: number, intent: WriteIntent): Promise<void>;
    /** Apply the preset, waiting out a cold wake. May run far longer than a write. */
    protected abstract applyPresetWhenReady(intent: WriteIntent): Promise<void>;
    /**
     * Ask the receiver whether the zone is in standby with nothing waking it.
     *
     * @param wasRefused - The receiver refused the preset, rather than not answering it
     */
    protected abstract confirmStandby(timeoutMs: number, wasRefused: boolean): Promise<boolean>;
    /**
     * Set On applies the preset; set Off leaves the receiver alone.
     *
     * HomeKit repeats On writes (Shortcuts, Control Center, retries), so
     * concurrent sets coalesce into one command. A repeat that comes later is
     * sent again even when this switch already reads On. That reading is from the
     * last poll, and someone may have used the front panel, or another preset may
     * have been tapped, since then. The commands are absolute, so sending one
     * twice changes nothing.
     */
    protected handleSetOn(value: CharacteristicValue): Promise<void>;
    /**
     * Stop an On that this switch is still trying to apply.
     *
     * Without this, an On tapped while the receiver boots would still change the
     * level or input up to a minute after the user turned the switch Off again.
     *
     * Only its own On. Presets of one kind on a zone share one newest write, and
     * a scene that turns one preset On often turns the others Off. Claiming the
     * newest write for every Off would stop the preset the scene asked for.
     */
    private takeBackPendingOn;
    private runSetOn;
    /**
     * Try once within HAP's write budget; hand a still-waking receiver to the
     * background so HomeKit gets a timely answer either way.
     *
     * A receiver that could not be reached fails the write, and so does a zone in
     * standby. Nothing is about to change that, so HomeKit must hear it now.
     *
     * @returns whether the preset is confirmed applied
     */
    private attemptPreset;
    /**
     * XR cold boot is ~15–20s, so the first not-ready is expected. Only say so
     * if the receiver is still refusing the command after that window.
     */
    private scheduleWakeNotReadyLog;
    private clearWakeNotReadyLog;
    private notePresetApplied;
    /**
     * Skip while a set is waiting on the receiver, and while the zone is in
     * standby — queries are flaky there.
     *
     * Standby is reported as Off rather than merely skipped. A preset means "the
     * zone is at this level / on this input", which cannot be true of a receiver
     * that is off; skipping without correcting the value left the switch stuck
     * On for the entire time the receiver stayed in standby.
     */
    protected shouldSkipPoll(): boolean;
    private reportStandbyAsOff;
    /** True when the client last saw this zone in standby. */
    protected abstract isZoneInStandby(): boolean;
    /** A set that started mid-poll also invalidates the poll result. */
    protected isSupersededSince(generation: number): boolean;
}
//# sourceMappingURL=preset-accessory.d.ts.map