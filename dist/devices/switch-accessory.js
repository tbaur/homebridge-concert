"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared behavior for the plugin's HomeKit Switch accessories:
 * Accessory Information, the Switch service, cached On state with set/poll race
 * protection, single-flight polling, and the warn-once poll failure ratchet.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SwitchAccessory = void 0;
const errors_1 = require("../errors");
const settings_1 = require("../settings");
const utils_1 = require("../utils");
/**
 * Base for the receiver switches. Subclasses decide how to read state and how
 * to handle a HomeKit write; everything else is shared.
 */
class SwitchAccessory {
    platform;
    accessory;
    switchService;
    /** Validated cache context; subclasses read their own fields from it. */
    context;
    zone;
    /** Cached value served to HomeKit gets. Means nothing until {@link hasObservedState}. */
    isOn = false;
    /** False until a query or set has revealed the receiver's real state. */
    hasObservedState = false;
    /** Consecutive failed polls; state becomes unknown once it reaches the limit. */
    consecutivePollFailures = 0;
    /**
     * How this walk's re-read failed. It does not count toward the streak, unless
     * {@link countAsPoll} finds that a scheduled poll joined the walk.
     */
    uncountedFailure;
    /** When the current failure streak was last reported at warn level. */
    lastPollFailureWarnAt = 0;
    /** A set that outlived its HomeKit write and is still completing. */
    backgroundSet;
    /**
     * The value that background set will produce, and the set it belongs to.
     * HomeKit was told the write succeeded, so reads report this until it lands.
     */
    pendingTarget;
    /**
     * Bumped only by HomeKit sets. A refresh that started before a set must not
     * overwrite that set; a set is only discarded by a newer set.
     */
    setGeneration = 0;
    /** In-flight refresh so overlapping poll ticks share one request. */
    refreshInFlight;
    /** True after the first consecutive poll failure has been logged at warn. */
    pollFailureActive = false;
    /**
     * What HomeKit held before the first write that is not settled by a reading
     * yet. It is all there is to go back to while no state has been read.
     */
    valueBeforeSet;
    constructor(platform, accessory) {
        this.platform = platform;
        this.accessory = accessory;
        const { Service, Characteristic } = this.platform;
        // Cache content is deserialized from disk and may predate the current
        // version, so it is validated rather than asserted.
        const context = (0, utils_1.parseAccessoryContext)(this.accessory);
        this.context = context;
        this.zone = context.zone;
        const displayName = this.accessory.displayName;
        const information = this.accessory.getService(Service.AccessoryInformation);
        if (information) {
            information
                .setCharacteristic(Characteristic.Name, displayName)
                .setCharacteristic(Characteristic.Manufacturer, settings_1.MANUFACTURER)
                .setCharacteristic(Characteristic.Model, context.model)
                .setCharacteristic(Characteristic.SerialNumber, (0, utils_1.ensureAccessorySerialNumber)(this.accessory))
                .setCharacteristic(Characteristic.FirmwareRevision, (0, settings_1.readPluginVersion)(this.platform.log));
        }
        else {
            this.platform.log.debug(`${displayName}: no AccessoryInformation service to populate`);
        }
        this.switchService = this.accessory.getService(Service.Switch)
            ?? this.accessory.addService(Service.Switch, displayName);
        this.switchService.displayName = displayName;
        this.switchService.setCharacteristic(Characteristic.Name, displayName);
        this.switchService.getCharacteristic(Characteristic.On)
            .onGet(this.handleGetOn.bind(this))
            .onSet(this.handleSetOn.bind(this));
        // The Home app's Identify button is otherwise silent. The receiver has no
        // identify command, so acknowledge in the log rather than doing nothing.
        this.accessory.on('identify', () => {
            this.platform.log.info(`${this.displayName}: identify requested (zone ${this.zone})`);
        });
    }
    /** Name shown in HomeKit and used to prefix this accessory's log lines. */
    get displayName() {
        return this.accessory.displayName;
    }
    /** Word used when reporting the On state. */
    get onLabel() {
        return 'ON';
    }
    /** Word used when reporting the Off state. */
    get offLabel() {
        return 'OFF';
    }
    /** True when this tick should not query the receiver at all. */
    shouldSkipPoll() {
        return this.hasPendingSet;
    }
    /**
     * True when a set has started or finished since `generation` was captured,
     * meaning a poll result in hand is already stale.
     */
    isSupersededSince(generation) {
        return generation !== this.setGeneration || this.hasPendingSet;
    }
    /**
     * Poll the receiver and push the result into HomeKit. Safe to call on a timer.
     * Concurrent callers share a single in-flight request (single-flight).
     *
     * `(external)` means the change was observed by polling — remote, front panel,
     * HDMI-CEC, etc. — not a HomeKit write handled by this plugin.
     */
    async refresh(reason = 'poll') {
        this.uncountedFailure = undefined;
        if (this.shouldSkipPoll()) {
            return;
        }
        if (this.refreshInFlight) {
            return this.refreshInFlight;
        }
        this.refreshInFlight = this.runRefresh(reason).finally(() => {
            this.refreshInFlight = undefined;
        });
        return this.refreshInFlight;
    }
    countAsPoll() {
        if (this.uncountedFailure !== undefined) {
            this.noteRefreshFailed(this.uncountedFailure, 'poll');
            this.uncountedFailure = undefined;
        }
    }
    async runRefresh(reason) {
        const setGenerationAtStart = this.setGeneration;
        try {
            const observation = await this.observeState(reason);
            if (this.isSupersededSince(setGenerationAtStart)) {
                return;
            }
            this.applyObservation(observation);
        }
        catch (error) {
            if (this.isSupersededSince(setGenerationAtStart)) {
                return;
            }
            // Keep the last known On value: a transient timeout must not flip the
            // switch and then log a fake "(external)" change when the poll recovers.
            this.noteRefreshFailed((0, utils_1.describeError)(error), reason);
        }
    }
    applyObservation({ on, detail }) {
        if (on !== this.isOn || !this.hasObservedState) {
            // `(external)` means something else changed it — remote, front panel,
            // HDMI-CEC. The first read after a restart is discovery, not a change, so
            // reporting it as external sent operators looking for a cause that was
            // never there.
            const cause = this.hasObservedState ? 'external' : 'initial';
            const suffix = detail === undefined ? `(${cause})` : `(${detail}, ${cause})`;
            this.platform.log.info(`${this.displayName}: ${on ? this.onLabel : this.offLabel} ${suffix}`);
        }
        this.recordState(on);
        this.pushCharacteristic(on);
    }
    /** Remember confirmed state so HomeKit gets stop reporting "No Response". */
    recordState(on) {
        this.isOn = on;
        this.hasObservedState = true;
        this.valueBeforeSet = undefined;
        this.uncountedFailure = undefined;
        this.consecutivePollFailures = 0;
        // Clears the warn ratchet too. Resetting only the counter meant a recovery
        // silently ended a failure streak without saying so, and demoted the *next*
        // streak's first failure to debug for up to an hour.
        this.notePollRecovered();
    }
    /**
     * Run a HomeKit-initiated write with set/poll race protection.
     *
     * `apply` returns whether the change is confirmed applied; returning `false`
     * means it was handed to {@link completeInBackground} and `onApplied` must
     * wait for that. `onApplied` runs only when no newer set superseded this one,
     * so a concurrent poll cannot invalidate a successful plugin-driven set.
     */
    async runTrackedSet(apply, onApplied) {
        const mySet = ++this.setGeneration;
        this.valueBeforeSet ??= Boolean(this.switchService.getCharacteristic(this.platform.Characteristic.On).value);
        try {
            const applied = await apply();
            if (mySet !== this.setGeneration || !applied) {
                return;
            }
            onApplied();
        }
        catch (error) {
            if (error instanceof errors_1.SupersededError) {
                this.platform.log.debug(`${this.displayName}: write replaced by a newer one`);
                // A newer write on this switch settles the value itself. A write on
                // another switch does not, and HAP is about to store the value that was
                // tapped here, so put back what the receiver actually holds.
                if (mySet === this.setGeneration) {
                    this.restoreCharacteristic();
                }
                return;
            }
            if (error instanceof errors_1.ClientClosedError) {
                // Homebridge is shutting down; this is not a fault worth an error line.
                this.platform.log.debug(`${this.displayName}: set stopped: ${(0, utils_1.describeError)(error)}`);
                throw this.hapError(error);
            }
            this.platform.log.error(`${this.displayName}: set failed: ${(0, utils_1.describeError)(error)}`);
            this.platform.log.debug((0, utils_1.describeErrorStack)(error));
            // Throwing is what refuses the write: HAP then keeps the value it had.
            this.restoreCharacteristic();
            throw this.hapError(error);
        }
    }
    /**
     * Put back the last value read from the receiver, for a write that did not
     * take effect, or No Response when nothing has been read.
     *
     * {@link isOn} starts out false and keeps its value through an outage, so
     * pushing it without a reading would tell HomeKit about an Off that nobody
     * saw, or an On from before the receiver went away. An error alone is not
     * enough either: HAP keeps the value and tells no controller, so every open
     * Home app would go on showing the write as done. So the value from before
     * the write goes out first, and reads then report No Response.
     *
     * Deferred to the next macrotask on purpose: HAP assigns the *written* value
     * to the characteristic after the set handler resolves, so anything pushed
     * before that is overwritten and the Home app keeps showing the value the
     * user tapped. The value is read then too, in case a newer write has landed.
     */
    restoreCharacteristic() {
        setImmediate(() => {
            const { On } = this.platform.Characteristic;
            if (this.hasObservedState) {
                this.switchService.updateCharacteristic(On, this.isOn);
            }
            else {
                if (this.valueBeforeSet !== undefined) {
                    this.switchService.updateCharacteristic(On, this.valueBeforeSet);
                }
                this.switchService.updateCharacteristic(On, this.notObservedError());
            }
        });
    }
    /**
     * Refuse a write that sends nothing while the receiver's state is unknown.
     *
     * Accepting it would turn a switch that reads No Response into a plain Off.
     *
     * @throws a HAP status when no state has been read
     */
    assertObserved() {
        if (!this.hasObservedState) {
            throw this.notObservedError();
        }
    }
    notObservedError() {
        return this.hapError(new Error('receiver state not observed yet'));
    }
    /** Push confirmed state to HomeKit immediately (poll path, no HAP write pending). */
    pushCharacteristic(on) {
        this.switchService.updateCharacteristic(this.platform.Characteristic.On, on);
    }
    /** True while a set that outlived its HomeKit write is still running. */
    get hasPendingSet() {
        return this.backgroundSet !== undefined;
    }
    /**
     * The in-flight background set, if any. Never rejects.
     *
     * The set itself (not just its presence) so a deferred wake log can end with
     * the wake it belongs to.
     */
    get pendingBackgroundSet() {
        return this.backgroundSet;
    }
    /**
     * Stop answering reads with the value a background set was going to produce.
     *
     * For a set that the user took back. It may need a moment to notice, and a
     * read in that moment must not flip the tile On again.
     */
    forgetPendingTarget() {
        this.pendingTarget = undefined;
    }
    /**
     * Finish a set that cannot complete inside HAP's write budget.
     *
     * HAP abandons a write handler after {@link HOMEKIT_WRITE_BUDGET_MS} plus its
     * own grace period and discards whatever the handler eventually returns, so a
     * receiver that needs ~20s to wake can never be waited out inside the write.
     * The write is acknowledged and the real outcome pushed to HomeKit when known.
     * So this is only for a receiver that is known to be there: for any other
     * failure the write has to throw, or HomeKit reports a success that never was.
     *
     * @param target - The On value the set will produce, reported to HomeKit
     *   reads until the set finishes
     */
    completeInBackground(describe, target, run, onApplied) {
        const mySet = this.setGeneration;
        const settle = async () => {
            try {
                await run();
                if (mySet === this.setGeneration) {
                    onApplied();
                }
            }
            catch (error) {
                if (mySet !== this.setGeneration) {
                    return;
                }
                if (error instanceof errors_1.SupersededError) {
                    // Another switch's write replaced this one. HomeKit still shows the
                    // value that was tapped here, so put back the real one.
                    this.platform.log.debug(`${this.displayName}: ${describe} replaced by a newer write`);
                    this.restoreCharacteristic();
                    return;
                }
                if (error instanceof errors_1.ClientClosedError) {
                    this.platform.log.debug(`${this.displayName}: ${describe} stopped: ${(0, utils_1.describeError)(error)}`);
                    return;
                }
                this.platform.log.error(`${this.displayName}: ${describe} did not complete: ${(0, utils_1.describeError)(error)}`);
                // HomeKit was told the write succeeded; put the real value back.
                this.restoreCharacteristic();
            }
        };
        // Nothing above is expected to throw, but this promise is deliberately not
        // awaited by anyone, so an escaping rejection would be unhandled and would
        // terminate the Homebridge process.
        const pending = settle()
            .catch((error) => {
            this.platform.log.error(`${this.displayName}: background completion failed: ${(0, utils_1.describeError)(error)}`);
        })
            .finally(() => {
            if (this.backgroundSet === pending) {
                this.backgroundSet = undefined;
                this.pendingTarget = undefined;
            }
        });
        this.backgroundSet = pending;
        this.pendingTarget = { generation: mySet, on: target };
    }
    handleGetOn() {
        // Someone is looking. Answer with what is known now, and have it corrected
        // in a moment if the remote or the front panel has changed it since.
        this.platform.refreshOnRead();
        // HomeKit was told this write succeeded. Answering a read with the old
        // value would flip the tile back, and a Shortcut would act on it.
        const pending = this.pendingTarget;
        if (pending !== undefined && pending.generation === this.setGeneration) {
            return pending.on;
        }
        // Reporting "No Response" beats answering with a fabricated Off that an
        // automation might act on before the first poll completes.
        this.assertObserved();
        return this.isOn;
    }
    /**
     * Map a failure onto a HomeKit status.
     *
     * A RangeError is a permanent configuration fault (bad volume or unknown
     * source), so it must not be reported as a retryable comms problem.
     * HapStatusError, rather than a raw Error, keeps Homebridge from logging
     * "Unhandled error thrown inside write handler".
     */
    hapError(error) {
        // Taken from the injected HAP namespace rather than imported from
        // `homebridge`: the host module is ESM-only, and a CommonJS plugin should
        // not depend on being able to `require` it.
        const { HAPStatus, HapStatusError } = this.platform.api.hap;
        const status = error instanceof RangeError
            ? HAPStatus.INVALID_VALUE_IN_REQUEST
            : HAPStatus.SERVICE_COMMUNICATION_FAILURE;
        return new HapStatusError(status);
    }
    noteRefreshFailed(message, reason) {
        if (reason === 'post-set') {
            // The receiver routinely rejects reads for ~20s after waking, so a failure
            // on this opportunistic re-read is expected. Reporting it at warn — or
            // counting it toward the "No Response" streak — would raise a false alarm
            // every time the user powers on.
            this.platform.log.debug(`${this.displayName}: post-set re-read failed: ${message}`);
            this.uncountedFailure = message;
            return;
        }
        this.consecutivePollFailures += 1;
        const now = Date.now();
        // Re-warn periodically: a receiver that has been offline for days should not
        // be represented by a single warn line that has long since rotated away.
        const shouldWarn = !this.pollFailureActive
            || now - this.lastPollFailureWarnAt >= settings_1.POLL_FAILURE_REWARN_MS;
        if (shouldWarn) {
            this.pollFailureActive = true;
            this.lastPollFailureWarnAt = now;
            this.platform.log.warn(`${this.displayName}: poll failed: ${message}`);
        }
        else {
            this.platform.log.debug(`${this.displayName}: poll failed: ${message}`);
        }
        // Reported after the failure itself so the log reads in causal order.
        // Keep the last known value for a brief streak so one timeout does not flip
        // the switch, but stop asserting it once the receiver is plainly gone.
        if (this.consecutivePollFailures >= settings_1.POLL_FAILURES_BEFORE_UNKNOWN && this.hasObservedState) {
            this.hasObservedState = false;
            this.platform.log.warn(`${this.displayName}: state unknown after ${this.consecutivePollFailures} `
                + 'failed polls; reporting No Response');
        }
    }
    notePollRecovered() {
        if (!this.pollFailureActive) {
            return;
        }
        this.pollFailureActive = false;
        this.lastPollFailureWarnAt = 0;
        this.platform.log.info(`${this.displayName}: poll recovered`);
    }
}
exports.SwitchAccessory = SwitchAccessory;
//# sourceMappingURL=switch-accessory.js.map