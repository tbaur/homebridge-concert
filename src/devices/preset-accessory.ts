/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared behavior for "preset" switches (volume level, input
 * source): On means the zone already matches the configured target, setting On
 * applies it, and setting Off is a no-op.
 */

import type { CharacteristicValue } from 'homebridge'

import { isReceiverNotReadyError, type WriteIntent } from '../api'
import {
  HOMEKIT_WRITE_BUDGET_MS,
  WAKE_NOT_READY_LOG_AFTER_MS,
  WAKE_RETRY_TIMEOUT_SEC,
} from '../settings'
import { SwitchAccessory } from './switch-accessory'

/**
 * A Switch that reports whether the zone matches one configured target value.
 *
 * Off carries no instruction — it only means "not at this preset" — so a HomeKit
 * Off write snaps the characteristic back instead of changing the receiver.
 */
/** An On write in progress, and the intent it claimed once it started. */
interface InFlightSet {
  done: Promise<void>
  intent?: WriteIntent
}

export abstract class PresetSwitchAccessory extends SwitchAccessory {
  /** In-flight On write so HomeKit write storms share one command. */
  private setInFlight?: InFlightSet

  /** Pending “still not ready” info log; cleared if the wake finishes first. */
  private wakeNotReadyLogTimer?: ReturnType<typeof setTimeout>

  /** Human-readable target, used in the `SET …` log line. */
  protected abstract get targetLabel(): string

  /** What this preset polls (`volume`, `source`), used in skip logs. */
  protected abstract get presetKind(): string

  /**
   * Start a write of this preset's kind on its zone.
   *
   * Any other preset of the same kind on the zone is superseded, so two scenes
   * fired during a cold boot end on the one fired last.
   */
  protected abstract beginPresetWrite(): WriteIntent

  /** One bounded attempt, sized to answer inside HAP's write budget. */
  protected abstract applyPresetNow(timeoutMs: number, intent: WriteIntent): Promise<void>

  /** Apply the preset, waiting out a cold wake. May run far longer than a write. */
  protected abstract applyPresetWhenReady(intent: WriteIntent): Promise<void>

  /**
   * Set On applies the preset; set Off is a no-op.
   *
   * HomeKit repeats On writes (Shortcuts, Control Center, retries), so skip
   * when already at the preset and coalesce concurrent sets into one command.
   */
  protected async handleSetOn(value: CharacteristicValue): Promise<void> {
    const on = Boolean(value)
    if (!on) {
      // Off carries no instruction; put the characteristic back where it was.
      this.snapCharacteristic(this.isOn)
      return
    }

    // Only skip on a reading recent enough to trust. A stale "already at
    // target" would silently drop the write when someone has since changed the
    // level or input at the front panel.
    if (this.isOn && this.isStateFresh()) {
      // Nothing to send, but this is still the newest tap: claim it so another
      // preset of this kind still retrying on the zone stops and cannot land.
      this.beginPresetWrite()
      this.snapCharacteristic(true)
      return
    }

    // Join a write already under way, unless another preset has replaced it
    // since. Joining a replaced write would drop this tap along with it.
    const inFlight = this.setInFlight
    if (inFlight !== undefined && inFlight.intent?.isCurrent() !== false) {
      return inFlight.done
    }

    const entry: InFlightSet = { done: Promise.resolve() }
    entry.done = this.runSetOn(entry).finally(() => {
      if (this.setInFlight === entry) {
        this.setInFlight = undefined
      }
    })
    this.setInFlight = entry
    return entry.done
  }

  private runSetOn(entry: InFlightSet): Promise<void> {
    return this.runTrackedSet(
      // Claimed inside the tracked set so a failure here still reaches HomeKit
      // as a HAP status rather than escaping the write handler.
      () => {
        const intent = this.beginPresetWrite()
        entry.intent = intent
        return this.attemptPreset(intent)
      },
      () => this.notePresetApplied(),
    )
  }

  /**
   * Try once within HAP's write budget; hand a still-waking receiver to the
   * background so HomeKit gets a timely answer either way.
   *
   * @returns whether the preset is confirmed applied
   */
  private async attemptPreset(intent: WriteIntent): Promise<boolean> {
    // A later write (success or another wake) must not inherit the old timer.
    this.clearWakeNotReadyLog()
    try {
      await this.applyPresetNow(HOMEKIT_WRITE_BUDGET_MS, intent)
      return true
    } catch (error) {
      if (!isReceiverNotReadyError(error)) {
        throw error
      }
      this.completeInBackground(
        `SET ${this.targetLabel}`,
        true,
        // Same intent as the write, so a newer preset of this kind stops it.
        () => this.applyPresetWhenReady(intent),
        () => this.notePresetApplied(),
      )
      this.scheduleWakeNotReadyLog()
      return false
    }
  }

  /**
   * XR cold boot is ~15–20s, so the first not-ready is expected. Only say so
   * if the receiver is still refusing the command after that window.
   */
  private scheduleWakeNotReadyLog(): void {
    this.clearWakeNotReadyLog()
    const pending = this.pendingBackgroundSet
    if (pending === undefined) {
      return
    }
    const timer = setTimeout(() => {
      this.wakeNotReadyLogTimer = undefined
      if (this.pendingBackgroundSet !== pending) {
        return
      }
      this.platform.log.info(
        `${this.displayName}: receiver is not ready (check power); `
        + `retrying in the background for up to ${WAKE_RETRY_TIMEOUT_SEC}s`,
      )
    }, WAKE_NOT_READY_LOG_AFTER_MS)
    timer.unref?.()
    this.wakeNotReadyLogTimer = timer
  }

  private clearWakeNotReadyLog(): void {
    if (this.wakeNotReadyLogTimer === undefined) {
      return
    }
    clearTimeout(this.wakeNotReadyLogTimer)
    this.wakeNotReadyLogTimer = undefined
  }

  private notePresetApplied(): void {
    this.recordState(true)
    this.pushCharacteristic(true)
    this.platform.log.info(`${this.displayName}: SET ${this.targetLabel}`)
    // Sibling presets on this zone are now wrong (only one level or input can be
    // active) and the receiver is necessarily awake, so power may be wrong too.
    this.platform.requestRefresh()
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
  protected override shouldSkipPoll(): boolean {
    if (super.shouldSkipPoll() || this.setInFlight) {
      return true
    }
    if (this.isZoneInStandby()) {
      this.reportStandbyAsOff()
      return true
    }
    return false
  }

  private reportStandbyAsOff(): void {
    if (this.isOn) {
      this.platform.log.info(`${this.displayName}: OFF (zone in standby)`)
    }
    this.recordState(false)
    this.pushCharacteristic(false)
    this.platform.log.debug(
      `${this.displayName}: skipping ${this.presetKind} poll (zone in standby)`,
    )
  }

  /** True when the client last saw this zone in standby. */
  protected abstract isZoneInStandby(): boolean

  /** A set that started mid-poll also invalidates the poll result. */
  protected override isSupersededSince(generation: number): boolean {
    return super.isSupersededSince(generation) || this.setInFlight !== undefined
  }
}
