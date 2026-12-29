/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview HomeKit Switch for a configured receiver input / source.
 */

import type { PlatformAccessory } from 'homebridge'

import type { ConcertClient, WriteIntent } from '../api'
import { resolveSourceDefinition, type SourceId } from '../api/protocol'
import { PresetSwitchAccessory } from './preset-accessory'
import type { StateObservation } from './switch-accessory'
import type ConcertPlatform from '../platform'
import type { RefreshReason } from '../types'

/**
 * Exposes an input source as a HomeKit Switch:
 * On → current source equals the target; set On → select that source.
 * Set Off leaves the input alone (Off only means "not on this input").
 */
export class SourcePresetAccessory extends PresetSwitchAccessory {
  private readonly targetSource: SourceId
  private readonly targetSourceLabel: string

  constructor(
    platform: ConcertPlatform,
    accessory: PlatformAccessory,
    private readonly client: ConcertClient,
  ) {
    super(platform, accessory)
    const { source } = this.context
    if (typeof source !== 'string') {
      throw new Error(`${accessory.displayName}: sourcePreset context is missing source`)
    }
    const definition = resolveSourceDefinition(source)
    if (!definition) {
      throw new Error(
        `${accessory.displayName}: sourcePreset context has unknown source "${source}"`,
      )
    }
    this.targetSource = definition.id
    this.targetSourceLabel = definition.label
  }

  protected get targetLabel(): string {
    return this.targetSourceLabel
  }

  protected get presetKind(): string {
    return 'source'
  }

  protected beginPresetWrite(): WriteIntent {
    return this.client.beginWrite('source', this.zone)
  }

  protected async applyPresetNow(timeoutMs: number, intent: WriteIntent): Promise<void> {
    await this.client.setSource(this.targetSource, this.zone, { timeoutMs, intent })
  }

  protected async applyPresetWhenReady(intent: WriteIntent): Promise<void> {
    // Retries politely while the XR finishes waking so Shortcuts need no Wait.
    await this.client.setSourceWhenReady(this.targetSource, this.zone, { intent })
  }

  protected async confirmStandby(timeoutMs: number, wasRefused: boolean): Promise<boolean> {
    return this.client.isInStandby(this.zone, { timeoutMs, wasRefused })
  }

  protected async observeState(reason: RefreshReason): Promise<StateObservation> {
    const current = await this.client.getSource(this.zone, reason)
    return {
      on: current === this.targetSource,
      detail: `source ${resolveSourceDefinition(current)?.label ?? current}`,
    }
  }

  protected isZoneInStandby(): boolean {
    return this.client.getLastPowerState(this.zone) === false
  }
}
