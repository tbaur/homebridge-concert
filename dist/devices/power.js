"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview HomeKit Switch accessory for an AudioControl Concert receiver power state.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PowerAccessory = void 0;
const api_1 = require("../api");
const errors_1 = require("../errors");
const settings_1 = require("../settings");
const switch_accessory_1 = require("./switch-accessory");
/**
 * Exposes the receiver as a HomeKit Switch: On → power on, Off → standby.
 */
class PowerAccessory extends switch_accessory_1.SwitchAccessory {
    client;
    constructor(platform, accessory, client) {
        super(platform, accessory);
        this.client = client;
    }
    get offLabel() {
        return 'STANDBY';
    }
    /** Power the receiver on or put it into standby. */
    async handleSetOn(value) {
        const on = Boolean(value);
        return this.runTrackedSet(() => {
            // Claimed here, at the tap, so a confirm still running for an earlier
            // tap cannot send its command after this one.
            const intent = this.client.beginWrite('power', this.zone);
            if (!on) {
                // A volume or input still retrying on this zone can only fail once
                // the zone is in standby, and would log that it did.
                this.client.supersedeWrites(['volume', 'source'], this.zone);
            }
            return this.attemptPower(on, intent);
        }, () => this.notePowerApplied(on));
    }
    /**
     * Try the RC5 command within HAP's write budget.
     *
     * XR units sometimes apply a power command without echoing a frame, and
     * confirming that takes a settle plus one or more state queries — far longer
     * than HomeKit will wait. Acknowledge the write and confirm out of band.
     *
     * Only a receiver that is there but stayed silent gets that. One that could
     * not be reached, or that refused the command and is not in the requested
     * state either, fails the write.
     *
     * @returns whether the new power state is confirmed
     */
    async attemptPower(on, intent) {
        try {
            await this.client.setPower(on, this.zone, { timeoutMs: settings_1.POWER_SET_TIMEOUT_MS, intent });
            return true;
        }
        catch (error) {
            if (!(error instanceof errors_1.ConnectionError) || !(0, api_1.isReceiverWaking)(error)) {
                throw error;
            }
            const label = on ? this.onLabel : this.offLabel;
            // Without this a tap that is already replaced would answer reads with its
            // own value while the newer one is still being sent.
            (0, api_1.assertCurrent)(intent, `Power ${label}`);
            this.platform.log.info(`${this.displayName}: confirming ${label} in the background`);
            this.completeInBackground(label, on, 
            // Bounded: while this is pending the switch skips its polls, so an
            // unbounded confirm would also decide how long HomeKit goes unpolled.
            // Same intent as the write, so a later tap stops it.
            () => this.client.setPower(on, this.zone, { timeoutMs: settings_1.POWER_CONFIRM_TIMEOUT_MS, intent }), () => this.notePowerApplied(on));
            return false;
        }
    }
    notePowerApplied(on) {
        this.recordState(on);
        this.pushCharacteristic(on);
        this.platform.log.info(`${this.displayName}: ${on ? this.onLabel : this.offLabel}`);
        // Volume and source presets report differently once power changes.
        this.platform.requestRefresh();
    }
    async observeState(reason) {
        return { on: await this.client.getPowerState(this.zone, reason) };
    }
}
exports.PowerAccessory = PowerAccessory;
//# sourceMappingURL=power.js.map