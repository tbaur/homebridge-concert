/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { EventEmitter } from 'node:events'
import type net from 'node:net'

import type { PlatformAccessory } from 'homebridge'

import { ConcertClient as RealConcertClient, isReceiverWaking } from '../../src/api/client'
import { ANSWER_INVALID_STATE } from '../../src/api/protocol'
import { VolumePresetAccessory } from '../../src/devices/volume-preset'
import { ClientClosedError, ConnectionError, ProtocolError, SupersededError } from '../../src/errors'
import {
  HOMEKIT_WRITE_BUDGET_MS,
  POLL_FAILURES_BEFORE_UNKNOWN,
  WAKE_NOT_READY_LOG_AFTER_MS,
} from '../../src/settings'
import type { ConcertClient } from '../../src/api'
import type ConcertPlatform from '../../src/platform'
import { writeIntentStubs } from './fake-client'
import {
  FakeHapStatusError,
  HAPStatus,
  advanceInSteps,
  createFakeSwitch,
  flushDeferredUpdates,
} from './fake-hap'
import { FakeReceiver } from './fake-receiver'

/** Minimal client mock; tests override methods as needed. */
function mockClient(overrides: Record<string, unknown> = {}): ConcertClient {
  return {
    ...writeIntentStubs(),
    // The bounded foreground attempt; the wake retry runs in the background.
    setVolume: jest.fn().mockResolvedValue(undefined),
    setVolumeWhenReady: jest.fn().mockResolvedValue(undefined),
    getVolume: jest.fn(),
    getLastPowerState: jest.fn().mockReturnValue(undefined),
    isInStandby: jest.fn().mockResolvedValue(false),
    ...overrides,
  } as unknown as ConcertClient
}

function createPlatform(volume = 57, cachedValue = false) {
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
    displayName: 'XR-8S Volume',
    context: {
      kind: 'volumePreset',
      host: '198.51.100.50',
      port: 50_000,
      zone: 1,
      model: 'AudioControl Concert XR-8S',
      volume,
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

const NOT_READY_LOG = 'XR-8S Volume: receiver is not ready (check power); '
  + 'retrying in the background for up to 60s'

describe('VolumePresetAccessory', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('sets volume when turned On', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)

    // The foreground attempt is bounded so HAP gets an answer before it gives up.
    expect(client.setVolume).toHaveBeenCalledWith(
      57,
      1,
      { timeoutMs: HOMEKIT_WRITE_BUDGET_MS, intent: expect.objectContaining({ kind: 'volume', zone: 1 }) },
    )
    expect(client.setVolumeWhenReady).not.toHaveBeenCalled()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')
    await flushDeferredUpdates()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('sends the volume again when already at the preset', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
      getVolume: jest.fn().mockResolvedValue(57),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write
    await setHandler(true)

    // The level may have been changed at the front panel since the last read, so
    // dropping the write would silently do nothing. The command is absolute.
    expect(client.setVolume).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')
  })

  it('single-flights concurrent On writes into one setVolume', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let resolveSet: (() => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveSet = resolve
      })),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    const first = setHandler(true)
    const second = setHandler(true)
    const third = setHandler(true)

    expect(client.setVolume).toHaveBeenCalledTimes(1)
    resolveSet?.()
    await Promise.all([first, second, third])
    expect(client.setVolume).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledTimes(1)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')
  })

  it('sends one command for each On that HomeKit repeats after the last one finished', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)
    await setHandler(true)
    await setHandler(true)

    // Only writes that overlap share a command. Between two that do not, another
    // preset or the front panel may have changed the level.
    expect(client.setVolume).toHaveBeenCalledTimes(3)
  })

  it('leaves the receiver alone on Off and puts the characteristic back', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
      getVolume: jest.fn().mockResolvedValue(57),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write
    await setHandler(false)

    expect(client.setVolume).not.toHaveBeenCalled()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('reports On only when polled volume matches the target', async () => {
    const { platform, accessory, switchService } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn()
        .mockResolvedValueOnce(40)
        .mockResolvedValueOnce(57),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', false)

    await handler.refresh()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
    expect(platform.log.info).toHaveBeenCalledWith(
      expect.stringContaining('(level 57, external)'),
    )
  })

  it('keeps last known On when volume poll fails after being On', async () => {
    const { platform, accessory, switchService, onChar } = createPlatform()
    const client = mockClient({
      getLastPowerState: jest.fn().mockReturnValue(true),
      getVolume: jest.fn()
        .mockResolvedValueOnce(57)
        .mockRejectedValueOnce(new Error('standby')),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()

    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
    expect(switchService.updateCharacteristic).not.toHaveBeenCalledWith('On', false)
    expect(platform.log.warn).toHaveBeenCalledWith(
      'XR-8S Volume: poll failed: standby',
    )
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)
  })

  it('skips the volume query while the zone is in standby', async () => {
    const { platform, accessory } = createPlatform()
    const client = mockClient({
      getLastPowerState: jest.fn().mockReturnValue(false),
      getVolume: jest.fn().mockResolvedValue(57),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()

    expect(client.getVolume).not.toHaveBeenCalled()
    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S Volume: skipping volume poll (zone in standby)',
    )
  })

  it('reports Off when the zone enters standby instead of staying stuck On', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const powered = { value: true }
    const client = mockClient({
      getLastPowerState: jest.fn(() => powered.value),
      getVolume: jest.fn().mockResolvedValue(57),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)

    // The receiver goes to standby. A switch that means "the zone is at 57"
    // cannot be true of a receiver that is off.
    powered.value = false
    await handler.refresh()

    expect(getHandler()).toBe(false)
    expect(switchService.updateCharacteristic).toHaveBeenLastCalledWith('On', false)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: OFF (zone in standby)')
  })

  it('does not raise a warning for a post-set re-read that fails', async () => {
    const { platform, accessory } = createPlatform()
    const client = mockClient({
      getLastPowerState: jest.fn().mockReturnValue(true),
      getVolume: jest.fn().mockRejectedValue(new Error('invalid command in current state')),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)

    // The XR rejects reads for ~20s after waking, so the re-read triggered by a
    // power-on is expected to fail. Warning here cried wolf on every power-on.
    await handler.refresh('post-set')
    expect(platform.log.warn).not.toHaveBeenCalled()
    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S Volume: post-set re-read failed: invalid command in current state',
    )

    // A scheduled poll failing is real news and still warns.
    await handler.refresh('poll')
    expect(platform.log.warn).toHaveBeenCalledWith(
      'XR-8S Volume: poll failed: invalid command in current state',
    )
  })

  it('asks the platform to re-read siblings after a successful set', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await setHandler(true)

    // Only one level can be active, so other presets on this zone are now wrong.
    expect(platform.requestRefresh).toHaveBeenCalled()
  })

  it('keeps the last read value and throws HapStatusError when setVolume fails', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn().mockResolvedValue(40),
      setVolume: jest.fn().mockRejectedValue(new Error('offline')),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write

    await expect(setHandler(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    expect(state.value).toBe(false)
    expect(state.events).toEqual([])
  })

  it('distinguishes a permanent value fault from a comms failure', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(new RangeError('Volume must be 0–99')),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    // A bad configured value can never succeed, so HomeKit must not present it
    // as a retryable communication problem.
    await expect(setHandler(true)).rejects.toMatchObject({
      status: HAPStatus.INVALID_VALUE_IN_REQUEST,
    })
  })

  it('reports a transport failure as a communication error', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(new Error('Timed out')),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await expect(setHandler(true)).rejects.toMatchObject({
      status: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    })
  })

  it('acknowledges the write and finishes in the background when the receiver is waking', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    let finishWake: (() => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(
        new ProtocolError('volume set rejected: invalid command in current state', {
          answerCode: ANSWER_INVALID_STATE,
        }),
      ),
      setVolumeWhenReady: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        finishWake = resolve
      })),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    // HAP abandons a write after ~9s, so a 60s wake retry cannot be reported
    // through it. The write must resolve, not reject.
    await expect(setHandler(true)).resolves.toBeUndefined()
    expect(client.setVolumeWhenReady).toHaveBeenCalledWith(57, 1, { intent: expect.objectContaining({ kind: 'volume', zone: 1 }) })
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)
    expect(platform.log.info).not.toHaveBeenCalledWith('XR-8S Volume: SET 57')

    finishWake?.()
    await flushDeferredUpdates()

    // Only once the background work lands is HomeKit told the real value.
    // A normal 15–20s boot must not emit the not-ready info line.
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('defers the not-ready info log until the receiver has had 30s to wake', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar } = createPlatform()
    let finishWake: (() => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(
        new ProtocolError('volume set rejected: invalid command in current state', {
          answerCode: ANSWER_INVALID_STATE,
        }),
      ),
      setVolumeWhenReady: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        finishWake = resolve
      })),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await expect(setHandler(true)).resolves.toBeUndefined()
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)

    await jest.advanceTimersByTimeAsync(WAKE_NOT_READY_LOG_AFTER_MS - 1)
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)

    await jest.advanceTimersByTimeAsync(1)
    expect(platform.log.info).toHaveBeenCalledWith(NOT_READY_LOG)

    finishWake?.()
    await jest.advanceTimersByTimeAsync(0)
  })

  it('does not emit the not-ready log when the wake finishes before 30s', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar } = createPlatform()
    let finishWake: (() => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(
        new ProtocolError('volume set rejected: invalid command in current state', {
          answerCode: ANSWER_INVALID_STATE,
        }),
      ),
      setVolumeWhenReady: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        finishWake = resolve
      })),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await expect(setHandler(true)).resolves.toBeUndefined()
    finishWake?.()
    await jest.advanceTimersByTimeAsync(0)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')

    await jest.advanceTimersByTimeAsync(WAKE_NOT_READY_LOG_AFTER_MS)
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)
  })

  it('leaves no timer behind once the background set has ended', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(new ConnectionError('no reply', { reached: true })),
      // As on shutdown.
      setVolumeWhenReady: jest.fn().mockRejectedValue(new ClientClosedError('Client closed')),
    })
    new VolumePresetAccessory(platform, accessory, client)

    await onChar.write(true)
    await jest.advanceTimersByTimeAsync(0)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('keeps the not-ready log of a newer write when the older one ends', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar } = createPlatform()
    const finish: (() => void)[] = []
    let isFirstCurrent = true
    const client = mockClient({
      beginWrite: jest.fn()
        .mockReturnValueOnce({ kind: 'volume', zone: 1, isCurrent: () => isFirstCurrent })
        .mockReturnValue({ kind: 'volume', zone: 1, isCurrent: () => true }),
      setVolume: jest.fn().mockRejectedValue(new ConnectionError('no reply', { reached: true })),
      setVolumeWhenReady: jest.fn(() => new Promise<void>((resolve) => {
        finish.push(resolve)
      })),
    })
    new VolumePresetAccessory(platform, accessory, client)

    await onChar.write(true)
    isFirstCurrent = false
    await onChar.write(true)
    finish[0]?.()
    await jest.advanceTimersByTimeAsync(WAKE_NOT_READY_LOG_AFTER_MS)
    expect(platform.log.info).toHaveBeenCalledWith(NOT_READY_LOG)
    finish[1]?.()
    await jest.advanceTimersByTimeAsync(0)
  })

  it('cancels a pending not-ready log when a later write succeeds', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar } = createPlatform()
    const notReady = new ProtocolError('invalid command in current state', {
      answerCode: ANSWER_INVALID_STATE,
    })
    const client = mockClient({
      setVolume: jest.fn()
        .mockRejectedValueOnce(notReady)
        .mockResolvedValueOnce(undefined),
      setVolumeWhenReady: jest.fn().mockImplementation(() => new Promise<void>(() => {
        // First wake is still running when the second write lands.
      })),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await expect(setHandler(true)).resolves.toBeUndefined()
    await expect(setHandler(true)).resolves.toBeUndefined()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')

    await jest.advanceTimersByTimeAsync(WAKE_NOT_READY_LOG_AFTER_MS)
    expect(platform.log.info).not.toHaveBeenCalledWith(NOT_READY_LOG)
  })

  it('corrects HomeKit when the background completion ultimately fails', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(
        new ProtocolError('invalid command in current state', {
          answerCode: ANSWER_INVALID_STATE,
        }),
      ),
      setVolumeWhenReady: jest.fn().mockRejectedValue(new Error('gave up after 60s')),
    })

    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await expect(setHandler(true)).resolves.toBeUndefined()
    await flushDeferredUpdates()

    expect(platform.log.error).toHaveBeenCalledWith(
      'XR-8S Volume: SET 57 did not complete: gave up after 60s',
    )
    // The switch was never read, so every phone gets the value from before the
    // tap, and a read says No Response.
    expect(state.events).toEqual([true, false])
    expect(state.status).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(() => onChar.read()).toThrow(FakeHapStatusError)
  })

  it('requires volume in context', () => {
    const { platform, accessory } = createPlatform()
    ;(accessory.context as { volume?: number }).volume = undefined
    const client = mockClient()

    expect(() => new VolumePresetAccessory(platform, accessory, client)).toThrow(/missing volume/)
  })

  it('reports No Response until real state has been observed', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({ getVolume: jest.fn().mockResolvedValue(57) })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    const getHandler = onChar.read

    expect(() => getHandler()).toThrow(FakeHapStatusError)

    await handler.refresh()
    expect(getHandler()).toBe(true)
  })

  it('single-flights concurrent refresh calls', async () => {
    const { platform, accessory } = createPlatform()
    let resolvePoll: ((value: number) => void) | undefined
    const client = mockClient({
      getVolume: jest.fn().mockImplementation(() => new Promise<number>((resolve) => {
        resolvePoll = resolve
      })),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    const first = handler.refresh()
    const second = handler.refresh()
    expect(client.getVolume).toHaveBeenCalledTimes(1)
    resolvePoll?.(57)
    await Promise.all([first, second])
  })

  it('logs recovery after a successful poll following failures', async () => {
    const { platform, accessory } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce(40),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()
    await handler.refresh()

    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S Volume: poll failed: timeout',
    )
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Volume: poll recovered')
  })

  it('discards a stale poll that finishes after a set', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    let resolvePoll: ((value: number) => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockResolvedValue(undefined),
      getVolume: jest.fn().mockImplementation(() => new Promise<number>((resolve) => {
        resolvePoll = resolve
      })),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    const pendingRefresh = handler.refresh()
    const setHandler = onChar.write
    await setHandler(true)
    resolvePoll?.(40)
    await pendingRefresh

    expect(switchService.updateCharacteristic).not.toHaveBeenCalledWith('On', false)
    const getHandler = onChar.read
    expect(getHandler()).toBe(true)
  })

  it('skips poll ticks while a volume set is in flight', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let resolveSet: (() => void) | undefined
    const client = mockClient({
      setVolume: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveSet = resolve
      })),
      getVolume: jest.fn().mockResolvedValue(40),
    })

    const handler = new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    const pendingSet = setHandler(true)
    await handler.refresh()
    expect(client.getVolume).not.toHaveBeenCalled()
    resolveSet?.()
    await pendingSet
  })

  it('ends on the preset tapped last when two are retried through a cold boot', async () => {
    jest.useFakeTimers({ now: 0 })
    // Volume sets are refused with 0x85 until the receiver is ready at 11s.
    const state = { volume: 10, applied: [] as number[] }
    const createConnection = (() => {
      const socket = Object.assign(new EventEmitter(), {
        write: (data: Buffer, callback?: (error?: Error | null) => void) => {
          callback?.(null)
          const ready = Date.now() >= 11_000
          const level = data[4]
          if (ready && data[2] === 0x0d && level !== 0xf0) {
            state.volume = level
            state.applied.push(level)
          }
          // A booting receiver already reports that it is on.
          const refused = Buffer.from([0x21, data[1], 0x0d, ANSWER_INVALID_STATE, 0x00, 0x0d])
          const accepted = Buffer.from([0x21, data[1], 0x0d, 0x00, 0x01, state.volume, 0x0d])
          const powered = Buffer.from([0x21, data[1], 0x00, 0x00, 0x01, 0x01, 0x0d])
          const reply = data[2] === 0x00 ? powered : ready ? accepted : refused
          queueMicrotask(() => socket.emit('data', reply))
          return true
        },
        destroy: () => undefined,
      })
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    }) as unknown as typeof net.createConnection
    const client = new RealConcertClient({ host: '192.0.2.10', createConnection })
    const movie = createPlatform(40)
    const music = createPlatform(60)
    new VolumePresetAccessory(movie.platform, movie.accessory, client)
    new VolumePresetAccessory(music.platform, music.accessory, client)
    const setMovie = movie.onChar.write
    const setMusic = music.onChar.write

    const first = setMovie(true)
    for (let elapsed = 0; elapsed < 1_000; elapsed += 250) {
      await jest.advanceTimersByTimeAsync(250)
    }
    const second = setMusic(true)
    for (let elapsed = 0; elapsed < 20_000; elapsed += 250) {
      await jest.advanceTimersByTimeAsync(250)
    }
    await Promise.allSettled([first, second])

    expect(state.volume).toBe(60)
    expect(state.applied).toEqual([60])
    // The replaced preset quietly takes its On back instead of reporting a
    // failure. It was never read, so a read says No Response.
    expect(movie.platform.log.error).not.toHaveBeenCalled()
    expect(movie.state.events).toEqual([true, false])
    expect(movie.state.status).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(() => movie.onChar.read()).toThrow(FakeHapStatusError)
    client.close()
  })

  it('resolves quietly and puts the real value back when another preset replaced the write', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn().mockResolvedValue(40),
      setVolume: jest.fn().mockRejectedValue(new SupersededError('Volume 57 was replaced by a newer write')),
    })
    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()
    const setHandler = onChar.write

    await expect(setHandler(true)).resolves.toBeUndefined()
    await flushDeferredUpdates()
    expect(platform.log.error).not.toHaveBeenCalled()
    expect(state.value).toBe(false)
  })

  it('does not log an error when shutdown stops a background retry', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(new ConnectionError('Timed out waiting for a response', { reached: true })),
      setVolumeWhenReady: jest.fn().mockRejectedValue(
        new ClientClosedError('Client closed while waiting for the receiver'),
      ),
    })
    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    await setHandler(true)
    await flushDeferredUpdates()
    expect(platform.log.error).not.toHaveBeenCalled()
  })

  it('claims the newest write even when the preset is already on', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = mockClient({ getVolume: jest.fn().mockResolvedValue(57) })
    const handler = new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write
    await handler.refresh()

    await setHandler(true)
    // Another volume preset still retrying must stop.
    expect(client.beginWrite).toHaveBeenCalledWith('volume', 1)
  })

  it('does not join an in-flight write that another preset has replaced', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let current = true
    let release: (() => void) | undefined
    const client = mockClient({
      beginWrite: jest.fn((kind: string, zone: number) => ({ kind, zone, isCurrent: () => current })),
      setVolume: jest.fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => {
          release = resolve
        }))
        .mockResolvedValue(undefined),
    })
    new VolumePresetAccessory(platform, accessory, client)
    const setHandler = onChar.write

    const first = setHandler(true)
    expect(client.setVolume).toHaveBeenCalledTimes(1)
    // Another preset of this kind claims a newer write, then this one is tapped again.
    current = false
    const second = setHandler(true)
    expect(client.setVolume).toHaveBeenCalledTimes(2)

    current = true
    release?.()
    await Promise.all([first, second])
  })

  describe('on a real client', () => {
    /** Presets that share one receiver and one client, each already read once. */
    async function createPresets(receiver: FakeReceiver, ...volumes: number[]) {
      jest.useFakeTimers({ now: 0 })
      const client = new RealConcertClient({
        host: '192.0.2.10',
        createConnection: receiver.createConnection,
      })
      await client.getPowerState(1)
      const presets = []
      for (const volume of volumes) {
        const parts = createPlatform(volume)
        const handler = new VolumePresetAccessory(parts.platform, parts.accessory, client)
        await handler.refresh()
        parts.state.events.length = 0
        presets.push({ ...parts, handler })
      }
      return { client, presets }
    }

    it('fails a write to a zone in standby instead of retrying it for a minute', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)

      await expect(preset.onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError)
      expect(preset.state.events).toEqual([])
      expect(preset.onChar.read()).toBe(false)
      expect(preset.platform.log.error).toHaveBeenCalledWith(
        expect.stringContaining('zone 1 is in standby; turn it on first'),
      )

      // Nothing is left running that could jump the volume later.
      receiver.isOn = true
      await advanceInSteps(10_000)
      expect(receiver.appliedVolumes).toEqual([])
      client.close()
    })

    it('asks again when the zone went to standby after the last poll', async () => {
      const receiver = new FakeReceiver()
      receiver.isOn = true
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      // Turned off with the remote. The last poll still says On.
      receiver.isOn = false
      expect(client.getLastPowerState(1)).toBe(true)

      await expect(preset.onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError)
      // Every switch on the zone is out of date now, not only this one.
      expect(preset.platform.requestRefresh).toHaveBeenCalled()
      client.close()
    })

    it('applies a preset that follows a power-on, once the receiver has booted', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)

      await client.setPower(true, 1)
      receiver.readyAt = Date.now() + 15_000
      await expect(preset.onChar.write(true)).resolves.toBeUndefined()
      expect(preset.onChar.read()).toBe(true)

      await advanceInSteps(20_000)
      expect(receiver.appliedVolumes).toEqual([57])
      expect(preset.state.value).toBe(true)
      expect(preset.platform.log.error).not.toHaveBeenCalled()
      client.close()
    })

    it('applies a preset that waited behind a poll the booting receiver left unanswered', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      await client.setPower(true, 1)
      receiver.isSilent = true
      const poll = client.getPowerState(1).catch(() => undefined)

      // The poll makes room for it, but the booting receiver does not answer it either.
      const write = preset.onChar.write(true)
      await advanceInSteps(3_000)
      await expect(write).resolves.toBeUndefined()

      receiver.isSilent = false
      await advanceInSteps(20_000)
      await poll
      expect(receiver.volume).toBe(57)
      expect(preset.state.value).toBe(true)
      expect(preset.platform.log.error).not.toHaveBeenCalled()
      client.close()
    })

    it('applies a scene that is run again while the receiver boots', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      await client.setPower(true, 1)
      receiver.isSilent = true
      const poll = client.getPowerState(1).catch(() => undefined)
      await advanceInSteps(1_000)

      const power = client.setPower(true, 1, {
        timeoutMs: HOMEKIT_WRITE_BUDGET_MS,
        intent: client.beginWrite('power', 1),
      }).catch((error: unknown) => error)
      const write = preset.onChar.write(true)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      await expect(write).resolves.toBeUndefined()
      expect(isReceiverWaking(await power)).toBe(true)

      receiver.isSilent = false
      await advanceInSteps(20_000)
      await poll
      expect(receiver.volume).toBe(57)
      expect(preset.state.value).toBe(true)
      client.close()
    })

    it('applies a preset at once when a query still waits on a connection from before a restart', async () => {
      const receiver = new FakeReceiver()
      receiver.isOn = true
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      receiver.reboot()
      // Opening the Home app reads the switches, which starts a query.
      const query = client.getPowerState(1)
      await advanceInSteps(500)

      const write = preset.onChar.write(true)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      await expect(write).resolves.toBeUndefined()
      expect(receiver.appliedVolumes).toEqual([57])
      expect(preset.platform.log.info).toHaveBeenCalledWith('XR-8S Volume: SET 57')
      // The query only made room. It is asked again afterwards.
      await expect(query).resolves.toBe(true)
      client.close()
    })

    it.each([
      ['answers nothing', { isSilent: true }],
      ['refuses everything', { isRefusing: true }],
      ['refuses the volume and then answers nothing', { stallsAfterRefusal: true }],
    ])('keeps trying when the zone was just turned on with the remote and %s', async (_name, fault) => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      // The last poll says standby. The zone boots now.
      expect(client.getLastPowerState(1)).toBe(false)
      receiver.isOn = true
      Object.assign(receiver, fault)
      receiver.readyAt = 12_000

      const write = preset.onChar.write(true)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      await expect(write).resolves.toBeUndefined()

      await advanceInSteps(8_000)
      Object.assign(receiver, { isSilent: false, isRefusing: false, stallsAfterRefusal: false })
      await advanceInSteps(10_000)
      expect(receiver.appliedVolumes).toEqual([57])
      expect(preset.state.value).toBe(true)
      expect(preset.platform.log.error).not.toHaveBeenCalled()
      client.close()
    })

    it('fails when the receiver loses power, with or without a power-on in the same scene', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      receiver.isReachable = false

      const power = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS })
      const outcomes = Promise.all([
        expect(power).rejects.toBeInstanceOf(ConnectionError),
        expect(preset.onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError),
      ])
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      await outcomes

      const later = expect(preset.onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      await later
      expect(preset.state.events).toEqual([])
      client.close()
    })

    it('waits for a power-on that arrives with the preset in one scene', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      receiver.readyAt = 5_000

      // HomeKit starts every write of a scene at once, in no promised order.
      const presetWrite = preset.onChar.write(true)
      const power = client.setPower(true, 1)
      await Promise.all([presetWrite, power])

      await advanceInSteps(10_000)
      expect(receiver.appliedVolumes).toEqual([57])
      client.close()
    })

    it('stops waiting for a wake once the zone is put back into standby', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      await client.setPower(true, 1)
      await client.setPower(false, 1)

      await expect(preset.onChar.write(true)).rejects.toBeInstanceOf(FakeHapStatusError)
      client.close()
    })

    it('sends the preset again when the knob was turned right after a poll', async () => {
      const receiver = new FakeReceiver()
      receiver.isOn = true
      receiver.volume = 57
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      expect(preset.onChar.read()).toBe(true)
      receiver.volume = 80

      await preset.onChar.write(true)
      expect(receiver.volume).toBe(57)
      client.close()
    })

    it('ends on the last tap when two presets are tapped in turn', async () => {
      const receiver = new FakeReceiver()
      receiver.isOn = true
      const { client, presets: [loud, quiet] } = await createPresets(receiver, 57, 30)

      // The first preset still reads On when it is tapped again: nothing has
      // re-read it since the second one changed the level.
      await loud.onChar.write(true)
      await quiet.onChar.write(true)
      await loud.onChar.write(true)
      expect(receiver.appliedVolumes).toEqual([57, 30, 57])
      client.close()
    })

    it('stops its own pending On when it is turned Off', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      await client.setPower(true, 1)
      receiver.readyAt = Date.now() + 10_000
      await preset.onChar.write(true)
      expect(preset.onChar.read()).toBe(true)

      await advanceInSteps(3_000)
      await preset.onChar.write(false)
      // Reads must not go back to On while the retry winds down.
      expect(preset.onChar.read()).toBe(false)

      await advanceInSteps(20_000)
      expect(receiver.appliedVolumes).toEqual([])
      expect(preset.state.value).toBe(false)
      expect(preset.platform.log.error).not.toHaveBeenCalled()
      client.close()
    })

    it('stops an On that has not been answered yet when it is turned Off', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [preset] } = await createPresets(receiver, 57)
      await client.setPower(true, 1)
      receiver.readyAt = Date.now() + 10_000

      const on = preset.onChar.write(true)
      const off = preset.onChar.write(false)
      await Promise.all([on, off])
      await advanceInSteps(20_000)

      expect(receiver.appliedVolumes).toEqual([])
      // HAP stored the On when its handler returned, after the Off.
      expect(preset.state.value).toBe(false)
      client.close()
    })

    it('leaves another preset alone when this one is turned Off', async () => {
      const receiver = new FakeReceiver()
      const { client, presets: [loud, quiet] } = await createPresets(receiver, 57, 30)
      await client.setPower(true, 1)
      receiver.readyAt = Date.now() + 10_000

      // A scene that sets one level writes Off to the other preset.
      await loud.onChar.write(true)
      await quiet.onChar.write(true)
      await loud.onChar.write(false)
      await advanceInSteps(20_000)
      expect(receiver.appliedVolumes).toEqual([30])
      client.close()
    })
  })

  it('refuses Off while the state is unknown', async () => {
    // Homebridge just started and the receiver has not been read. The cache says On.
    const { platform, accessory, onChar, state } = createPlatform(57, true)
    new VolumePresetAccessory(platform, accessory, mockClient())

    await expect(onChar.write(false)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    expect(state.events).toEqual([])
    expect(() => onChar.read()).toThrow(FakeHapStatusError)
  })

  it('takes a pending On back on every phone when Off is refused because nothing was read', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      setVolume: jest.fn().mockRejectedValue(new ConnectionError('no reply', { reached: true })),
      setVolumeWhenReady: jest.fn(() => new Promise<void>(() => undefined)),
    })
    new VolumePresetAccessory(platform, accessory, client)
    await onChar.write(true)
    expect(state.events).toEqual([true])

    await expect(onChar.write(false)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    expect(state.events).toEqual([true, false])
    expect(() => onChar.read()).toThrow(FakeHapStatusError)
  })

  it('refuses Off again once failed polls have made the state unknown', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn().mockResolvedValueOnce(57).mockRejectedValue(new Error('offline')),
    })
    const handler = new VolumePresetAccessory(platform, accessory, client)
    for (let poll = 0; poll < 1 + POLL_FAILURES_BEFORE_UNKNOWN; poll++) {
      await handler.refresh()
    }
    state.events.length = 0

    await expect(onChar.write(false)).rejects.toBeInstanceOf(FakeHapStatusError)
    await flushDeferredUpdates()
    // The On from before the outage must not come back as if it were live.
    expect(state.events).toEqual([])
    expect(state.status).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  it('puts the last read value back even when the background work fails at once', async () => {
    const { platform, accessory, onChar, state } = createPlatform()
    const client = mockClient({
      getVolume: jest.fn().mockResolvedValue(40),
      setVolume: jest.fn().mockRejectedValue(
        new ProtocolError('invalid command in current state', { answerCode: ANSWER_INVALID_STATE }),
      ),
      setVolumeWhenReady: jest.fn().mockRejectedValue(new Error('gave up')),
    })
    const handler = new VolumePresetAccessory(platform, accessory, client)
    await handler.refresh()

    // HAP stores On when the handler returns, which is after this failure.
    await onChar.write(true)
    await flushDeferredUpdates()
    expect(state.value).toBe(false)
    expect(onChar.read()).toBe(false)
  })
})
