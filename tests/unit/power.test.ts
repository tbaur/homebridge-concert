/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { EventEmitter } from 'node:events'
import type net from 'node:net'

import type { PlatformAccessory } from 'homebridge'

import { ConcertClient } from '../../src/api/client'
import { PowerAccessory } from '../../src/devices/power'
import { RC5_POWER_OFF, RC5_POWER_ON } from '../../src/api/protocol'
import { ClientClosedError, ConnectionError } from '../../src/errors'
import {
  POLL_FAILURES_BEFORE_UNKNOWN,
  POWER_CONFIRM_TIMEOUT_MS,
  POWER_SET_TIMEOUT_MS,
} from '../../src/settings'
import type ConcertPlatform from '../../src/platform'
import { writeIntentStubs } from './fake-client'

const HAPStatus = {
  SERVICE_COMMUNICATION_FAILURE: -70402,
  INVALID_VALUE_IN_REQUEST: -70410,
} as const

class FakeHapStatusError extends Error {
  constructor(readonly status: number) {
    super(`HapStatusError:${status}`)
    this.name = 'HapStatusError'
  }
}

function createPlatform() {
  const onChar = {
    onGet: jest.fn().mockReturnThis(),
    onSet: jest.fn().mockReturnThis(),
  }
  const switchService = {
    setCharacteristic: jest.fn().mockReturnThis(),
    getCharacteristic: jest.fn().mockReturnValue(onChar),
    updateCharacteristic: jest.fn(),
  }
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
    log: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
  } as unknown as ConcertPlatform

  const accessory = {
    displayName: 'XR-8S Power',
    context: {
      kind: 'power',
      host: '198.51.100.50',
      port: 50_000,
      zone: 1,
      model: 'AudioControl Concert XR-8S',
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

  return { platform, accessory, switchService, onChar, infoService }
}

/** The snap-back to HomeKit is deferred a macrotask so HAP cannot clobber it. */
async function flushDeferredUpdates(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

/**
 * A receiver that accepts the connection and then says nothing, so every
 * request can only end in a timeout.
 */
function createSilentConnection(): typeof net.createConnection {
  return (() => {
    const socket = Object.assign(new EventEmitter(), {
      write: (_data: Buffer, callback?: (error?: Error | null) => void) => {
        callback?.(null)
        return true
      },
      destroy: () => undefined,
    })
    queueMicrotask(() => socket.emit('connect'))
    return socket as unknown as net.Socket
  }) as unknown as typeof net.createConnection
}

/**
 * Let fake time pass in small steps so the microtask chains between a timeout,
 * its retry, and the next socket all get a chance to run.
 */
async function advanceInSteps(totalMs: number, stepMs = 50): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await jest.advanceTimersByTimeAsync(stepMs)
  }
}

/**
 * A receiver that applies every RC5 power command it is sent but says nothing
 * until `silentUntil`, like one that is still bringing its network up.
 */
function createWakingReceiver(silentUntil: number) {
  const state = { on: false, commands: [] as string[] }
  const createConnection = (() => {
    const socket = Object.assign(new EventEmitter(), {
      write: (data: Buffer, callback?: (error?: Error | null) => void) => {
        callback?.(null)
        if (data[2] === 0x08 && data[5] === RC5_POWER_ON) {
          state.on = true
          state.commands.push('ON')
        }
        if (data[2] === 0x08 && data[5] === RC5_POWER_OFF) {
          state.on = false
          state.commands.push('OFF')
        }
        if (Date.now() >= silentUntil) {
          const reply = data[2] === 0x08
            ? Buffer.from([0x21, data[1], 0x08, 0x00, 0x02, data[4], data[5], 0x0d])
            : Buffer.from([0x21, data[1], 0x00, 0x00, 0x01, state.on ? 1 : 0, 0x0d])
          queueMicrotask(() => socket.emit('data', reply))
        }
        return true
      },
      destroy: () => undefined,
    })
    queueMicrotask(() => socket.emit('connect'))
    return socket as unknown as net.Socket
  }) as unknown as typeof net.createConnection
  return { state, createConnection }
}

describe('PowerAccessory', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('sets power on and updates local state', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockResolvedValue(undefined),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    await setHandler(true)

    expect(client.setPower).toHaveBeenCalledWith(true, 1, { timeoutMs: POWER_SET_TIMEOUT_MS, intent: expect.objectContaining({ kind: 'power', zone: 1 }) })
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: ON')
    await flushDeferredUpdates()
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('sets standby and reports it as STANDBY, not OFF', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockResolvedValue(undefined),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    await setHandler(false)

    expect(client.setPower).toHaveBeenCalledWith(false, 1, { timeoutMs: POWER_SET_TIMEOUT_MS, intent: expect.objectContaining({ kind: 'power', zone: 1 }) })
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: STANDBY')
  })

  it('reports an externally observed power-off as STANDBY (external)', async () => {
    const { platform, accessory } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()

    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: STANDBY (external)')
  })

  it('reports No Response again after a sustained failure streak', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const reachable = { value: true }
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn(() => (reachable.value
        ? Promise.resolve(true)
        : Promise.reject(new Error('Timed out connecting')))),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean

    await handler.refresh()
    expect(getHandler()).toBe(true)

    reachable.value = false
    for (let i = 0; i < POLL_FAILURES_BEFORE_UNKNOWN - 1; i++) {
      await handler.refresh()
      // A short streak keeps the last known value so one timeout cannot make
      // the switch flicker.
      expect(getHandler()).toBe(true)
    }

    await handler.refresh()
    expect(() => getHandler()).toThrow(FakeHapStatusError)
    expect(platform.log.warn).toHaveBeenCalledWith(
      `XR-8S Power: state unknown after ${POLL_FAILURES_BEFORE_UNKNOWN} `
      + 'failed polls; reporting No Response',
    )

    // Recovery restores a real value and announces that the streak ended.
    reachable.value = true
    await handler.refresh()
    expect(getHandler()).toBe(true)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: poll recovered')
  })

  it('acknowledges the write and confirms power in the background', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    let confirm: (() => void) | undefined
    const setPower = jest.fn()
      .mockRejectedValueOnce(new ConnectionError('Timed out waiting for a response'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        confirm = resolve
      }))
    const client = { ...writeIntentStubs(), setPower, getPowerState: jest.fn() } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    // HAP abandons the write at ~9s, and confirming a missing ack takes longer,
    // so the write must resolve and the confirmation continue out of band.
    await expect(setHandler(true)).resolves.toBeUndefined()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: confirming ON in the background')
    expect(platform.log.info).not.toHaveBeenCalledWith('XR-8S Power: ON')
    // The confirm outlives the write, so it carries its own overall budget
    // rather than inheriting the write's.
    expect(setPower).toHaveBeenLastCalledWith(true, 1, { timeoutMs: POWER_CONFIRM_TIMEOUT_MS, intent: expect.objectContaining({ kind: 'power', zone: 1 }) })

    confirm?.()
    await flushDeferredUpdates()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: ON')
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('gives up on the background power confirm within its declared budget', async () => {
    jest.useFakeTimers()
    const { platform, accessory, onChar, switchService } = createPlatform()
    // Per-request timeouts long enough that the write plus its verification
    // queries would outlive the budget. At the shipped 5s they stop short of it
    // on their own, so the declared ceiling would never be what ends the confirm.
    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: POWER_CONFIRM_TIMEOUT_MS / 2,
      createConnection: createSilentConnection(),
    })

    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    const pendingWrite = setHandler(true)
    await advanceInSteps(POWER_SET_TIMEOUT_MS)
    await expect(pendingWrite).resolves.toBeUndefined()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: confirming ON in the background')

    await advanceInSteps(POWER_CONFIRM_TIMEOUT_MS)

    // Without a budget the confirm runs as long as the per-request timeouts
    // allow, and this switch skips every poll for the whole of it.
    expect(platform.log.error).toHaveBeenCalledWith(
      expect.stringContaining('XR-8S Power: ON did not complete'),
    )
    // HomeKit was told the write succeeded, so the real value has to go back.
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', false)
    client.close()
  })

  it('sets FirmwareRevision from the package version', () => {
    const { platform, accessory, infoService } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    expect(infoService.setCharacteristic).toHaveBeenCalledWith('FirmwareRevision', expect.stringMatching(/^\d+\.\d+\.\d+/))
  })

  it('uses a persisted opaque SerialNumber, not host:port', () => {
    const { platform, accessory, infoService } = createPlatform()
    ;(accessory.context as { serialNumber?: string }).serialNumber = 'persisted-serial'
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    expect(infoService.setCharacteristic).toHaveBeenCalledWith('SerialNumber', 'persisted-serial')
    expect(infoService.setCharacteristic).not.toHaveBeenCalledWith(
      'SerialNumber',
      expect.stringContaining('198.51.100.50'),
    )
  })

  it('reverts the characteristic and throws HapStatusError when setPower fails', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockRejectedValue(new Error('offline')),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient

    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    await expect(setHandler(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', false)
    expect(platform.log.error).toHaveBeenCalledWith(expect.stringContaining('offline'))
  })

  it('polls power state into HomeKit', async () => {
    const { platform, accessory, switchService } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn().mockResolvedValue(true),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    await handler.refresh()

    expect(client.getPowerState).toHaveBeenCalledWith(1)
    expect(switchService.updateCharacteristic).toHaveBeenCalledWith('On', true)
  })

  it('warns once on poll failure then demotes to debug', async () => {
    const { platform, accessory } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn().mockRejectedValue(new Error('Timed out waiting for response')),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()

    expect(platform.log.warn).toHaveBeenCalledTimes(1)
    expect(platform.log.warn).toHaveBeenCalledWith(
      'XR-8S Power: poll failed: Timed out waiting for response',
    )
    expect(platform.log.debug).toHaveBeenCalledWith(
      'XR-8S Power: poll failed: Timed out waiting for response',
    )
  })

  it('discards a stale poll that finishes after a set', async () => {
    const { platform, accessory, onChar, switchService } = createPlatform()
    let resolvePoll: ((value: boolean) => void) | undefined
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockResolvedValue(undefined),
      getPowerState: jest.fn().mockImplementation(() => new Promise<boolean>((resolve) => {
        resolvePoll = resolve
      })),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    const pendingRefresh = handler.refresh()
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    await setHandler(true)
    resolvePoll?.(false)
    await pendingRefresh

    expect(switchService.updateCharacteristic).not.toHaveBeenCalledWith('On', false)
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: ON')
    expect(platform.log.info).not.toHaveBeenCalledWith(expect.stringContaining('(external)'))
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean
    expect(getHandler()).toBe(true)
  })

  it('logs ON from HomeKit set even when a poll starts during setPower', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let resolveSet: (() => void) | undefined
    let resolvePoll: ((value: boolean) => void) | undefined
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockImplementation(() => new Promise<void>((resolve) => {
        resolveSet = resolve
      })),
      getPowerState: jest.fn().mockImplementation(() => new Promise<boolean>((resolve) => {
        resolvePoll = resolve
      })),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    const pendingSet = setHandler(true)
    const pendingRefresh = handler.refresh()
    resolveSet?.()
    await pendingSet
    resolvePoll?.(true)
    await pendingRefresh

    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: ON')
    expect(platform.log.info).not.toHaveBeenCalledWith('XR-8S Power: ON (external)')
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean
    expect(getHandler()).toBe(true)
  })

  it('distinguishes the first reading from a later external change', async () => {
    const { platform, accessory } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)

    // The first read after a restart is discovery. Calling it "(external)" sent
    // operators hunting for a change that never happened.
    await handler.refresh()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: ON (initial)')
    expect(platform.log.info).not.toHaveBeenCalledWith('XR-8S Power: ON (external)')

    // A later change really was made by something else.
    await handler.refresh()
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: STANDBY (external)')
  })

  it('reports the initial reading even when it matches the assumed default', async () => {
    const { platform, accessory } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn().mockResolvedValue(false),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    await handler.refresh()

    // Previously silent, which left the log with no record of the startup state.
    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: STANDBY (initial)')
  })

  it('reports No Response until real state has been observed', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn().mockResolvedValue(true),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean

    // Answering "off" before the first poll would let an automation act on a
    // value the plugin invented.
    expect(() => getHandler()).toThrow(FakeHapStatusError)

    await handler.refresh()
    expect(getHandler()).toBe(true)
  })

  it('single-flights concurrent refresh calls', async () => {
    const { platform, accessory } = createPlatform()
    let resolvePoll: ((value: boolean) => void) | undefined
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn().mockImplementation(() => new Promise<boolean>((resolve) => {
        resolvePoll = resolve
      })),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    const first = handler.refresh()
    const second = handler.refresh()
    expect(client.getPowerState).toHaveBeenCalledTimes(1)
    resolvePoll?.(true)
    await Promise.all([first, second])
  })

  it('logs recovery after a successful poll following failures', async () => {
    const { platform, accessory } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn(),
      getPowerState: jest.fn()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce(false),
    } as unknown as ConcertClient

    const handler = new PowerAccessory(platform, accessory, client)
    await handler.refresh()
    await handler.refresh()

    expect(platform.log.info).toHaveBeenCalledWith('XR-8S Power: poll recovered')
  })

  it('lets a later tap win while the receiver is slow to answer', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = createWakingReceiver(2_400)
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    const { platform, accessory, onChar } = createPlatform()
    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    // On while the receiver is silent, then Off a second later. The On attempt
    // must not finish in the background after the Off and turn the unit back on.
    const first = setHandler(true)
    await advanceInSteps(1_000)
    const second = setHandler(false)
    await advanceInSteps(10_000)
    await Promise.allSettled([first, second])

    expect(receiver.state.on).toBe(false)
    expect(receiver.state.commands.lastIndexOf('ON'))
      .toBeLessThan(receiver.state.commands.indexOf('OFF'))
    expect(platform.log.error).not.toHaveBeenCalled()
    client.close()
  })

  it('answers HomeKit reads with the written value while confirming in the background', async () => {
    const { platform, accessory, onChar } = createPlatform()
    let confirm: (() => void) | undefined
    const setPower = jest.fn()
      .mockRejectedValueOnce(new ConnectionError('Timed out waiting for a response'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        confirm = resolve
      }))
    const client = {
      ...writeIntentStubs(),
      setPower,
      getPowerState: jest.fn().mockResolvedValue(false),
    } as unknown as ConcertClient
    const handler = new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean
    await handler.refresh()
    expect(getHandler()).toBe(false)

    await setHandler(true)
    // HomeKit was told On. Answering a read with the old Off would flip the
    // tile back, and a Shortcut checking "If Power is Off" would act on it.
    expect(getHandler()).toBe(true)

    confirm?.()
    await flushDeferredUpdates()
    expect(getHandler()).toBe(true)
  })

  it('answers reads with the real value again once a background confirm fails', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const setPower = jest.fn()
      .mockRejectedValueOnce(new ConnectionError('Timed out waiting for a response'))
      .mockRejectedValueOnce(new ConnectionError('still no reply'))
    const client = {
      ...writeIntentStubs(),
      setPower,
      getPowerState: jest.fn().mockResolvedValue(false),
    } as unknown as ConcertClient
    const handler = new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>
    const getHandler = onChar.onGet.mock.calls[0][0] as () => boolean
    await handler.refresh()

    await setHandler(true)
    await flushDeferredUpdates()
    expect(getHandler()).toBe(false)
  })

  it('stops volume and source retries on the zone only when it goes to standby', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const stubs = writeIntentStubs()
    const client = {
      ...stubs,
      setPower: jest.fn().mockResolvedValue(undefined),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient
    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    await setHandler(true)
    expect(stubs.supersedeWrites).not.toHaveBeenCalled()
    await setHandler(false)
    expect(stubs.supersedeWrites).toHaveBeenCalledWith(['volume', 'source'], 1)
  })

  it('does not log an error when shutdown stops a background confirm', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const setPower = jest.fn()
      .mockRejectedValueOnce(new ConnectionError('Timed out waiting for a response'))
      .mockRejectedValueOnce(new ClientClosedError('Client closed before the request completed'))
    const client = { ...writeIntentStubs(), setPower, getPowerState: jest.fn() } as unknown as ConcertClient
    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    await setHandler(true)
    await flushDeferredUpdates()
    expect(platform.log.error).not.toHaveBeenCalled()
  })

  it('fails a write quietly when shutdown closes the client mid-write', async () => {
    const { platform, accessory, onChar } = createPlatform()
    const client = {
      ...writeIntentStubs(),
      setPower: jest.fn().mockRejectedValue(new ClientClosedError('Client is closed')),
      getPowerState: jest.fn(),
    } as unknown as ConcertClient
    new PowerAccessory(platform, accessory, client)
    const setHandler = onChar.onSet.mock.calls[0][0] as (value: boolean) => Promise<void>

    // HomeKit still gets a HAP status, but the log gets no error line, and the
    // write is not handed to a background confirm that could never finish.
    await expect(setHandler(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(platform.log.error).not.toHaveBeenCalled()
    expect(client.setPower).toHaveBeenCalledTimes(1)
  })
})
