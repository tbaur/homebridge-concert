/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview HomeKit Switch accessory for an AudioControl Concert receiver power state.
 */

import type { CharacteristicValue, PlatformAccessory } from 'homebridge'

import { assertCurrent, isReceiverWaking, type ConcertClient, type WriteIntent } from '../api'
import { ConnectionError } from '../errors'
import { POWER_CONFIRM_TIMEOUT_MS, POWER_SET_TIMEOUT_MS } from '../settings'
import { SwitchAccessory, type StateObservation } from './switch-accessory'
import type ConcertPlatform from '../platform'
import type { RefreshReason } from '../types'

/**
 * Exposes the receiver as a HomeKit Switch: On → power on, Off → standby.
 */
export class PowerAccessory extends SwitchAccessory {
  constructor(
    platform: ConcertPlatform,
    accessory: PlatformAccessory,
    private readonly client: ConcertClient,
  ) {
    super(platform, accessory)
  }

  protected override get offLabel(): string {
    return 'STANDBY'
  }

  /** Power the receiver on or put it into standby. */
  protected async handleSetOn(value: CharacteristicValue): Promise<void> {
    const on = Boolean(value)
    return this.runTrackedSet(
      () => {
        // Claimed here, at the tap, so a confirm still running for an earlier
        // tap cannot send its command after this one.
        const intent = this.client.beginWrite('power', this.zone)
        if (!on) {
          // A volume or input still retrying on this zone can only fail once
          // the zone is in standby, and would log that it did.
          this.client.supersedeWrites(['volume', 'source'], this.zone)
        }
        return this.attemptPower(on, intent)
      },
      () => this.notePowerApplied(on),
    )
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
  private async attemptPower(on: boolean, intent: WriteIntent): Promise<boolean> {
    try {
      await this.client.setPower(on, this.zone, { timeoutMs: POWER_SET_TIMEOUT_MS, intent })
      return true
    } catch (error) {
      if (!(error instanceof ConnectionError) || !isReceiverWaking(error)) {
        throw error
      }
      const label = on ? this.onLabel : this.offLabel
      // Without this a tap that is already replaced would answer reads with its
      // own value while the newer one is still being sent.
      assertCurrent(intent, `Power ${label}`)
      this.platform.log.info(`${this.displayName}: confirming ${label} in the background`)
      this.completeInBackground(
        label,
        on,
        // Bounded: while this is pending the switch skips its polls, so an
        // unbounded confirm would also decide how long HomeKit goes unpolled.
        // Same intent as the write, so a later tap stops it.
        () => this.client.setPower(on, this.zone, { timeoutMs: POWER_CONFIRM_TIMEOUT_MS, intent }),
        () => this.notePowerApplied(on),
      )
      return false
    }
  }

  private notePowerApplied(on: boolean): void {
    this.recordState(on)
    this.pushCharacteristic(on)
    this.platform.log.info(`${this.displayName}: ${on ? this.onLabel : this.offLabel}`)
    // Volume and source presets report differently once power changes.
    this.platform.requestRefresh()
  }

  protected async observeState(reason: RefreshReason): Promise<StateObservation> {
    return { on: await this.client.getPowerState(this.zone, reason) }
  }
}
