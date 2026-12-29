/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import type { PlatformAccessory } from 'homebridge'

import { ANSWER_INVALID_STATE } from '../../src/api/protocol'
import { SourcePresetAccessory } from '../../src/devices/source-preset'
import { ProtocolError } from '../../src/errors'
import { HOMEKIT_WRITE_BUDGET_MS } from '../../src/settings'
import type { ConcertClient } from '../../src/api'
import type ConcertPlatform from '../../src/platform'
import { writeIntentStubs } from './fake-client'
import {
  FakeHapStatusError,
  HAPStatus,
  createFakeSwitch,
  flushDeferredUpdates,
} from './fake-hap'

/** Minimal client mock; tests override methods as needed. */
function mockClient(overrides: Record<string, unknown> = {}): ConcertClient {
  return {
    ...writeIntentStubs(),
    // The bounded foreground attempt; the wake retry runs in the background.
    setSource: jest.fn().mockResolvedValue(undefined),
    setSourceWhenReady: jest.fn().mockResolvedValue(undefined),
    getSource: jest.fn(),
    getLastPowerState: jest.fn().mockReturnValue(undefined),
    isInStandby: jest.fn().mockResolvedValue(false),
    ...overrides,
  } as unknown as ConcertClient
}

function createPlatform(source = 'cd', cachedValue = false) {
  const { state, onChar, switchService } = createFakeSwitch(cachedValue)
  const infoService = {
    setCharacteristic: jest.fn().mockReturnThis(),
  }

  const platform = {
    Service: {
      Switch: 'Switch',
      AccessoryInformation: 'AccessoryInformation',
    },
    Characteristic: {
      On: 'On',
      Manufacturer: 'Manufacturer',
      Model: 'Model',
      SerialNumber: 'SerialNumber',
      FirmwareRevision: 'FirmwareRevision',
      Name: 'Name',
    },
    api: {
      hap: {
        HapStatusError: FakeHapStatusError,
        HAPStatus,
      },
    },
    requestRefresh: jest.fn(),
    refreshOnRead: jest.fn(),
    log: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
  } as unknown as ConcertPlatform

  const accessory = {
    displayName: 'XR-8S CD',
    context: {
      kind: 'sourcePreset',
      host: '198.51.100.50',
      port: 50_000,
      zone: 1,
      model: 'AudioControl Concert XR-8S',
      source,
    },
    getService: jest.fn((service: string) => {
      if (service === 'AccessoryInformation') {
        return infoService
      }
      if (service === 'Switch') {
        return switchService
      }
      return undefined
    }),
    on: jest.fn(),
    addService: jest.fn(),
  } as unknown as PlatformAccessory

  return { platform, accessory, switchService, onChar, state }
}

describe('SourcePresetAccessory', () => {
  it('selects the configured source when turned On', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
    })

    new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)

    // The foreground attempt is bounded so HAP gets an answer before it gives up.
    expect(client.setSource).toHaveBeenCalledWith(
      'cd',
      1,
      { timeoutMs: HOMEKIT_WRITE_BUDGET_MS, intent: expect.objectContaining({ kind: 'source', zone: 1 }) },
    )
    expect(client.setSourceWhenReady).not.toHaveBeenCalled()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: SET CD')
    await flushDeferredUpdates()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('selects the source again when already on the target input', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
      getSource: jest.fn().mockResolvedValue('cd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write
    await setHandler(true)

    // The input may have been changed with the remote since the last read, so
    // dropping the write would silently do nothing. The command is absolute.
    expect(client.setSource).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: SET CD')
  })

  it('single-flights concurrent On writes into one setSource', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let resolveSet: (() => void) | undefined
    const client = mockClient({
      setSource: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveSet = resolve
      })),
    })

    new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    const first = setHandler(true)
    const second = setHandler(true)
    const third = setHandler(true)

    expect(client.setSource).toHaveBeenCalledTimes(1)
    resolveSet?.()
    await Promise.all([first, second, third])
    expect(client.setSource).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: SET CD')
  })

  it('sends one command for each On that HomeKit repeats after the last one finished', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
    })

    new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)
    await setHandler(true)
    await setHandler(true)

    expect(client.setSource).toHaveBeenCalledTimes(3)
  })

  it('leaves the receiver alone on Off and puts the characteristic back', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
      getSource: jest.fn().mockResolvedValue('cd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write
    await setHandler(false)

    expect(client.setSource).not.toHaveBeenCalled()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('reports On only when polled source matches the target', async () => {
    const { platform, accessory, switchService } = createPlatform()
    const client = mockClient({
      getSource: jest.fn()
        .mockResolvedValueOnce('bd')
        .mockResolvedValueOnce('cd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', false)

    await handler.refresh()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
    expect(platform.log.info).toHaveBeenCalledWith(
      expect.stringContaining('(source CD, external)'),
    )
  })

  it('keeps last known On when source poll fails after being On', async () => {
    const { platform, accessory, switchService, onChar } = createPlatform()
    const client = mockClient({
      getLastPowerState: jest.fn().mockReturnValue(true),
      getSource: jest.fn()
        .mockResolvedValueOnce('cd')
        .mockRejectedValueOnce(new Error('standby')),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()

    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
    expect(switchService.updateCharacteristic).not.toHaveBeenCalledWith('On', false)
    expect(platform.log.warn).toHaveBeenCalledWith(
      'XR-8S CD: poll failed: standby',
    )
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)
  })

  it('skips source poll when the zone is last known standby', async () => {
    const { platform, accessory } = createPlatform()
    const client = mockClient({
      getLastPowerState: jest.fn().mockReturnValue(false),
      getSource: jest.fn().mockResolvedValue('cd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()

    expect(client.getSource).not.toHaveBeenCalled()
    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S CD: skipping source poll (zone in standby)',
    )
  })

  it('reports Off when the zone enters standby instead of staying stuck On', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const powered = { value: true }
    const client = mockClient({
      getLastPowerState: jest.fn(() => powered.value),
      getSource: jest.fn().mockResolvedValue('cd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)

    powered.value = false
    await handler.refresh()

    expect(getHandler()).toBe(false)
    expect(switchService.updateCharacteristic).toHaveBeenLastCalledWith('On', false)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: OFF (zone in standby)')
  })

  it('asks the platform to re-read siblings after a successful set', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
    })

    new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)

    // Only one input can be active, so other source presets are now wrong.
    expect(platform.requestRefresh).toHaveBeenCalled()
  })

  it('keeps the last read value and throws HapStatusError when setSource fails', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getSource: jest.fn().mockResolvedValue('bd'),
      setSource: jest.fn().mockRejectedValue(new Error('offline')),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write

    await expect(setHandler(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    expect(state.value).toBe(false)
    expect(state.events).toEqual([])
  })

  it('fails the write instead of retrying it when the zone is in standby', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getSource: jest.fn().mockResolvedValue('bd'),
      setSource: jest.fn().mockRejectedValue(
        new ProtocolError('source set rejected', { answerCode: ANSWER_INVALID_STATE }),
      ),
      isInStandby: jest.fn().mockResolvedValue(true),
    })
    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()

    await expect(onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(client.setSourceWhenReady).not.toHaveBeenCalled()
    expect(state.events).toEqual([])
  })

  it('acknowledges the write and finishes in the background when the receiver is waking', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = mockClient({
      setSource: jest.fn().mockRejectedValue(
        new ProtocolError('source set rejected: invalid command in current state', {
          answerCode: ANSWER_INVALID_STATE,
        }),
      ),
      setSourceWhenReady: jest.fn().mockResolvedValue(undefined),
    })

    new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    // HAP abandons a write after ~9s, so the wake retry has to be handed off.
    // The not-ready info line waits 30s; a typical wake never reaches it.
    await expect(setHandler(true)).resolves.toBeUndefined()
    expect(platform.log.info).not.toHaveBeenCalledWith(
      'XR-8S CD: receiver is not ready (check power); '
      + 'retrying in the background for up to 60s',
    )
    expect(client.setSourceWhenReady).toHaveBeenCalledWith('cd', 1, { intent: expect.objectContaining({ kind: 'source', zone: 1 }) })

    await flushDeferredUpdates()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: SET CD')
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('requires source in context', () => {
    const { platform, accessory } = createPlatform()
    ;(accessory.context as { source?: string }).source = undefined
    const client = mockClient()

    expect(() => new SourcePresetAccessory(platform, accessory, client)).toThrow(/missing source/)
  })

  it('rejects unknown source in context', () => {
    const { platform, accessory } = createPlatform('tape')
    expect(() => new SourcePresetAccessory(platform, accessory, mockClient())).toThrow(
      /unknown source/,
    )
  })

  it('reports No Response until real state has been observed', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({ getSource: jest.fn().mockResolvedValue('cd') })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    const getHandler = onChar.read

    expect(() => getHandler()).toThrow(FakeHapStatusError)

    await handler.refresh()
    expect(getHandler()).toBe(true)
  })

  it('single-flights concurrent refresh calls', async () => {
    const { platform, accessory } = createPlatform()
    let resolvePoll: ((value: string) => void) | undefined
    const client = mockClient({
      getSource: jest.fn().mockImplementation(() => new Promise<string>((resolve) => {
        resolvePoll = resolve
      })),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    const first = handler.refresh()
    const second = handler.refresh()
    expect(client.getSource).toHaveBeenCalledTimes(1)
    resolvePoll?.('cd')
    await Promise.all([first, second])
  })

  it('logs recovery after a successful poll following failures', async () => {
    const { platform, accessory } = createPlatform()
    const client = mockClient({
      getSource: jest.fn()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce('bd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()
    await handler.refresh()

    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S CD: poll failed: timeout',
    )
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S CD: poll recovered')
  })

  it('discards a stale poll that finishes after a set', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    let resolvePoll: ((value: string) => void) | undefined
    const client = mockClient({
      setSource: jest.fn().mockResolvedValue(undefined),
      getSource: jest.fn().mockImplementation(() => new Promise<string>((resolve) => {
        resolvePoll = resolve
      })),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    const pendingRefresh = handler.refresh()
    const setHandler = onChar.write
    await setHandler(true)
    resolvePoll?.('bd')
    await pendingRefresh

    expect(switchService.updateCharacteristic).not.toHaveBeenCalledWith('On', false)
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)
  })

  it('skips poll ticks while a source set is in flight', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let resolveSet: (() => void) | undefined
    const client = mockClient({
      setSource: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveSet = resolve
      })),
      getSource: jest.fn().mockResolvedValue('bd'),
    })

    const handler = new SourcePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    const pendingSet = setHandler(true)
    await handler.refresh()
    expect(client.getSource).not.toHaveBeenCalled()
    resolveSet?.()
    await pendingSet
  })

  it('refuses Off while the state is unknown', async () => {
    const { platform, accessory, onChar, state } = createPlatform('cd', true)
    new SourcePresetAccessory(platform, accessory, mockClient())

    await expect(onChar.write(false)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    expect(state.events).toEqual([])
  })

  it('reads the receiver again when turned Off, in case the switch was out of date', async () => {
    // The remote selected another input, and this switch still reads On. A tap
    // in the Home app then sends Off, which must at least correct the tile.
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({ getSource: jest.fn().mockResolvedValue('cd') })
    const preset = new SourcePresetAccessory(platform, accessory, client)
    await preset.refresh('poll')

    await onChar.write(false)
    expect(platform.requestRefresh).toHaveBeenCalledTimes(1)
    expect(client.setSource).not.toHaveBeenCalled()
  })

  it('lets the platform look for a change whenever HomeKit reads the switch', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({ getSource: jest.fn().mockResolvedValue('cd') })
    const preset = new SourcePresetAccessory(platform, accessory, client)
    // Also while nothing has been read yet and the answer is No Response.
    expect(() => onChar.read()).toThrow(FakeHapStatusError)
    await preset.refresh('poll')
    expect(onChar.read()).toBe(true)
    expect(platform.refreshOnRead).toHaveBeenCalledTimes(2)
  })
})
