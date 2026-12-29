"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.PresetSwitchAccessory = void 0;
const api_1 = require("../api");
const errors_1 = require("../errors");
const settings_1 = require("../settings");
const switch_accessory_1 = require("./switch-accessory");
class PresetSwitchAccessory extends switch_accessory_1.SwitchAccessory {
    /** In-flight On write so HomeKit write storms share one command. */
    setInFlight;
    /** The intent of this switch's newest On, which may be finishing in the background. */
    lastIntent;
    /** Pending “still not ready” info log; cleared if the wake finishes first. */
    wakeNotReadyLogTimer;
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
    async handleSetOn(value) {
        const on = Boolean(value);
        if (!on) {
            this.takeBackPendingOn();
            // Off carries no other instruction; put the characteristic back where it
            // was. Also when the Off is refused: HomeKit may hold an On just taken back.
            this.restoreCharacteristic();
            this.assertObserved();
            // Then read the receiver again. A tap on a switch that still reads On
            // after the remote chose something else arrives here as Off, and the tile
            // has to be right before the user can tap it On.
            this.platform.requestRefresh();
            return;
        }
        // Join a write already under way, unless another preset has replaced it
        // since. Joining a replaced write would drop this tap along with it.
        const inFlight = this.setInFlight;
        if (inFlight !== undefined && inFlight.intent?.isCurrent() !== false) {
            return inFlight.done;
        }
        const entry = { done: Promise.resolve() };
        entry.done = this.runSetOn(entry).finally(() => {
            if (this.setInFlight === entry) {
                this.setInFlight = undefined;
            }
        });
        this.setInFlight = entry;
        return entry.done;
    }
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
    takeBackPendingOn() {
        const isPending = this.setInFlight !== undefined || this.hasPendingSet;
        if (!isPending || this.lastIntent?.isCurrent() !== true) {
            return;
        }
        this.beginPresetWrite();
        this.forgetPendingTarget();
    }
    runSetOn(entry) {
        return this.runTrackedSet(
        // Claimed inside the tracked set so a failure here still reaches HomeKit
        // as a HAP status rather than escaping the write handler.
        () => {
            const intent = this.beginPresetWrite();
            entry.intent = intent;
            this.lastIntent = intent;
            return this.attemptPreset(intent);
        }, () => this.notePresetApplied());
    }
    /**
     * Try once within HAP's write budget; hand a still-waking receiver to the
     * background so HomeKit gets a timely answer either way.
     *
     * A receiver that could not be reached fails the write, and so does a zone in
     * standby. Nothing is about to change that, so HomeKit must hear it now.
     *
     * @returns whether the preset is confirmed applied
     */
    async attemptPreset(intent) {
        // A later write (success or another wake) must not inherit the old timer.
        this.clearWakeNotReadyLog();
        const startedAt = Date.now();
        try {
            await this.applyPresetNow(settings_1.HOMEKIT_WRITE_BUDGET_MS, intent);
            return true;
        }
        catch (error) {
            if (!(0, api_1.isReceiverWaking)(error)) {
                throw error;
            }
            const remainingMs = settings_1.HOMEKIT_WRITE_BUDGET_MS - (Date.now() - startedAt);
            if (await this.confirmStandby(remainingMs)) {
                // Someone may have turned the zone off since the last poll, and then
                // every switch on it is out of date.
                this.platform.requestRefresh();
                throw new errors_1.ProtocolError(`zone ${this.zone} is in standby; turn it on first`, { cause: error });
            }
            (0, api_1.assertCurrent)(intent, `SET ${this.targetLabel}`);
            this.completeInBackground(`SET ${this.targetLabel}`, true, 
            // Same intent as the write, so a newer preset of this kind stops it.
            () => this.applyPresetWhenReady(intent), () => this.notePresetApplied());
            this.scheduleWakeNotReadyLog();
            return false;
        }
    }
    /**
     * XR cold boot is ~15–20s, so the first not-ready is expected. Only say so
     * if the receiver is still refusing the command after that window.
     */
    scheduleWakeNotReadyLog() {
        this.clearWakeNotReadyLog();
        const pending = this.pendingBackgroundSet;
        if (pending === undefined) {
            return;
        }
        const timer = setTimeout(() => {
            this.wakeNotReadyLogTimer = undefined;
            this.platform.log.info(`${this.displayName}: receiver is not ready (check power); `
                + `retrying in the background for up to ${settings_1.WAKE_RETRY_TIMEOUT_SEC}s`);
        }, settings_1.WAKE_NOT_READY_LOG_AFTER_MS);
        timer.unref?.();
        this.wakeNotReadyLogTimer = timer;
        // Never rejects. A newer write has its own timer by then.
        void pending.then(() => {
            if (this.wakeNotReadyLogTimer === timer) {
                this.clearWakeNotReadyLog();
            }
        });
    }
    clearWakeNotReadyLog() {
        if (this.wakeNotReadyLogTimer === undefined) {
            return;
        }
        clearTimeout(this.wakeNotReadyLogTimer);
        this.wakeNotReadyLogTimer = undefined;
    }
    notePresetApplied() {
        this.recordState(true);
        this.pushCharacteristic(true);
        this.platform.log.info(`${this.displayName}: SET ${this.targetLabel}`);
        // Sibling presets on this zone are now wrong (only one level or input can be
        // active) and the receiver is necessarily awake, so power may be wrong too.
        this.platform.requestRefresh();
    }
    /**
     * Skip while a set is waiting on the receiver, and while the zone is in
     * standby — queries are flaky there.
     *
     * Standby is reported as Off rather than merely skipped. A preset means "the
     * zone is at this level / on this input", which cannot be true of a receiver
     * that is off; skipping without correcting the value left the switch stuck
     * On for the entire time the receiver stayed in standby.
     */
    shouldSkipPoll() {
        if (super.shouldSkipPoll() || this.setInFlight) {
            return true;
        }
        if (this.isZoneInStandby()) {
            this.reportStandbyAsOff();
            return true;
        }
        return false;
    }
    reportStandbyAsOff() {
        if (this.isOn) {
            this.platform.log.info(`${this.displayName}: OFF (zone in standby)`);
        }
        this.recordState(false);
        this.pushCharacteristic(false);
        this.platform.log.debug(`${this.displayName}: skipping ${this.presetKind} poll (zone in standby)`);
    }
    /** A set that started mid-poll also invalidates the poll result. */
    isSupersededSince(generation) {
        return super.isSupersededSince(generation) || this.setInFlight !== undefined;
    }
}
exports.PresetSwitchAccessory = PresetSwitchAccessory;
//# sourceMappingURL=preset-accessory.js.map