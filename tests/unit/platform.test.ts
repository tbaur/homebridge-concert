/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { EventEmitter } from 'node:events'
import net from 'node:net'

import type { API, Logging, PlatformAccessory } from 'homebridge'

import { ConcertClient } from '../../src/api/client'
import type { ExchangeResult } from '../../src/api/client'
import { ConcertSignals } from '../../src/concert-signals'
import { PagerDutySignals } from '../../src/pagerduty-signals'
import ConcertPlatform from '../../src/platform'
import {
  ANNOUNCED_SETTLE_MS,
  DEFAULT_REFRESH_RATE_SEC,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HOMEKIT_WRITE_BUDGET_MS,
  POLL_FAILURES_BEFORE_UNKNOWN,
  READ_REFRESH_GAP_MS,
  STATE_QUERY_RETRIES,
  STATE_QUERY_RETRY_MS,
  UNREACHABLE_POLLS_BEFORE_PAGE,
} from '../../src/settings'
import type { ConcertPlatformConfig } from '../../src/types'
import { advanceInSteps, createFakeSwitch } from './fake-hap'
import { FakeReceiver } from './fake-receiver'

type TestApi = API & { emit: (event: string) => void }

function createMockApi(): TestApi {
  const handlers = new Map<string, () => void>()

  const makeService = () => ({
    setCharacteristic: jest.fn().mockReturnThis(),
    getCharacteristic: jest.fn().mockReturnValue({
      onGet: jest.fn().mockReturnThis(),
      onSet: jest.fn().mockReturnThis(),
    }),
    updateCharacteristic: jest.fn(),
  })

  return {
    hap: {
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
      uuid: {
        generate: (value: string) => `uuid-${value}`,
      },
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
      HapStatusError: class extends Error {},
    },
    platformAccessory: jest.fn((displayName: string, uuid: string) => ({
      displayName,
      UUID: uuid,
      context: {},
      getService: jest.fn((service: string) => {
        if (service === 'AccessoryInformation' || service === 'Switch') {
          return makeService()
        }
        return undefined
      }),
      on: jest.fn(),
      addService: jest.fn(() => makeService()),
    })),
    registerPlatformAccessories: jest.fn(),
    unregisterPlatformAccessories: jest.fn(),
    updatePlatformAccessories: jest.fn(),
    on: jest.fn((event: string, handler: () => void) => {
      handlers.set(event, handler)
    }),
    emit(event: string) {
      handlers.get(event)?.()
    },
  } as unknown as TestApi
}

function createLog(): Logging {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    success: jest.fn(),
  } as unknown as Logging
}

function validConfig(overrides: Partial<ConcertPlatformConfig> = {}): ConcertPlatformConfig {
  return {
    platform: 'Concert',
    name: 'Zone One',
    host: '198.51.100.50',
    accessories: [
      { type: 'power', name: 'XR-8S Power', zone: 1 },
    ],
    ...overrides,
  }
}

/** Drain microtasks / immediates so sequential `refreshAll` can finish. */
async function settleRefresh(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('ConcertPlatform', () => {
  beforeEach(() => {
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockResolvedValue(false)
    jest.spyOn(ConcertClient.prototype, 'setPower').mockResolvedValue(undefined)
    jest.spyOn(ConcertClient.prototype, 'getVolume').mockResolvedValue(40)
    jest.spyOn(ConcertClient.prototype, 'setVolume').mockResolvedValue(undefined)
    jest.spyOn(ConcertClient.prototype, 'setVolumeWhenReady').mockResolvedValue(undefined)
    jest.spyOn(ConcertClient.prototype, 'getSource').mockResolvedValue('cd')
    jest.spyOn(ConcertClient.prototype, 'setSource').mockResolvedValue(undefined)
    jest.spyOn(ConcertClient.prototype, 'setSourceWhenReady').mockResolvedValue(undefined)
    jest.spyOn(ConcertClient.prototype, 'getLastPowerState').mockReturnValue(undefined)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('keeps cached accessories registered when host is missing', () => {
    const api = createMockApi()
    const log = createLog()
    const config = {
      platform: 'Concert',
      name: 'Concert',
      accessories: [{ type: 'power', name: 'XR-8S Power' }],
    } as ConcertPlatformConfig

    const platform = new ConcertPlatform(log, config, api)
    const cached = { UUID: 'cached', displayName: 'Cached' } as PlatformAccessory
    platform.configureAccessory(cached)
    api.emit('didFinishLaunching')

    expect(log.error).toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    // Unregistering would make HomeKit discard rooms, scenes, and automations
    // that the user cannot recover by fixing the config.
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(platform.accessories).toHaveLength(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No Response'))
  })

  it('stays disabled when accessories are missing', () => {
    const api = createMockApi()
    const log = createLog()
    const config = {
      platform: 'Concert',
      name: 'Concert',
      host: '198.51.100.50',
    } as ConcertPlatformConfig

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('accessories'))
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(log.info).not.toHaveBeenCalledWith('Platform ready')
  })

  it('says Platform ready once polling has started, as its last startup line', () => {
    const api = createMockApi()
    const log = createLog()

    new ConcertPlatform(log, validConfig(), api)
    api.emit('didFinishLaunching')

    const lines = (log.info as jest.Mock).mock.calls.map((call) => call[0] as string)
    const polling = lines.findIndex((line) => line.startsWith('Polling accessory state'))
    expect(polling).toBeGreaterThanOrEqual(0)
    expect(lines.indexOf('Platform ready')).toBe(polling + 1)
    expect(lines.filter((line) => line === 'Platform ready')).toHaveLength(1)
    api.emit('shutdown')
  })

  it('reports a discovery failure instead of throwing into Homebridge', () => {
    const api = createMockApi()
    const log = createLog()
    ;(api.platformAccessory as unknown as jest.Mock).mockImplementation(() => {
      throw new Error('accessory name is invalid')
    })

    new ConcertPlatform(log, validConfig(), api)

    // A throw here would escape the emitter and take down the host process.
    expect(() => api.emit('didFinishLaunching')).not.toThrow()
    // Contained to the one accessory, including a registration failure.
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Skipping accessory "XR-8S Power"'),
    )
  })

  it('survives a failure outside the per-accessory loop', () => {
    const api = createMockApi()
    const log = createLog()
    ;(api.unregisterPlatformAccessories as unknown as jest.Mock).mockImplementation(() => {
      throw new Error('HAP is unhappy')
    })

    const platform = new ConcertPlatform(log, validConfig(), api)
    platform.configureAccessory({ UUID: 'uuid-stale', displayName: 'Stale' } as PlatformAccessory)

    expect(() => api.emit('didFinishLaunching')).not.toThrow()
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to set up accessories'),
    )
  })

  it('makes cached switches read No Response when setup fails before their handlers exist', async () => {
    const api = createMockApi()
    const log = createLog()
    ;(api.unregisterPlatformAccessories as unknown as jest.Mock).mockImplementation(() => {
      throw new Error('HAP is unhappy')
    })
    const { onChar, switchService, state } = createFakeSwitch(true)
    const platform = new ConcertPlatform(log, validConfig(), api)
    platform.configureAccessory({ UUID: 'uuid-stale', displayName: 'Stale' } as PlatformAccessory)
    platform.configureAccessory({
      UUID: api.hap.uuid.generate('concert-z1:power'),
      displayName: 'XR-8S Power',
      context: { kind: 'power', zone: 1 },
      getService: jest.fn(() => switchService),
      on: jest.fn(),
    } as unknown as PlatformAccessory)

    api.emit('didFinishLaunching')

    // With no handler HAP would answer reads from its cache and accept writes.
    expect(() => onChar.read()).toThrow()
    await expect(onChar.write(false)).rejects.toThrow()
    expect(state.value).toBe(true)
    api.emit('shutdown')
  })

  it('registers power, volume, and source accessories on launch', async () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [
        { type: 'power', name: 'XR-8S Power', zone: 1 },
        { type: 'volumePreset', name: 'XR-8S Volume', zone: 1, volume: 57 },
        { type: 'sourcePreset', name: 'XR-8S CD', zone: 1, source: 'CD' },
      ],
    })
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockResolvedValue(true)
    jest.spyOn(ConcertClient.prototype, 'getLastPowerState').mockReturnValue(true)

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(3)
    expect(api.registerPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      expect.arrayContaining([
        expect.objectContaining({ displayName: 'XR-8S Power' }),
      ]),
    )
    expect(api.registerPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      expect.arrayContaining([
        expect.objectContaining({ displayName: 'XR-8S Volume' }),
      ]),
    )
    expect(api.registerPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      expect.arrayContaining([
        expect.objectContaining({ displayName: 'XR-8S CD' }),
      ]),
    )
    const registered = (api.registerPlatformAccessories as jest.Mock).mock.calls[0][2][0] as {
      context: { serialNumber: string }
    }
    expect(registered.context.serialNumber).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalled()
    expect(ConcertClient.prototype.getVolume).toHaveBeenCalled()
    expect(ConcertClient.prototype.getSource).toHaveBeenCalled()
    api.emit('shutdown')
  })

  it('skips volume poll on launch when the zone is in standby', async () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [
        { type: 'power', name: 'XR-8S Power', zone: 1 },
        { type: 'volumePreset', name: 'XR-8S Volume', zone: 1, volume: 57 },
      ],
    })
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockResolvedValue(false)
    jest.spyOn(ConcertClient.prototype, 'getLastPowerState').mockReturnValue(false)

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalled()
    expect(ConcertClient.prototype.getVolume).not.toHaveBeenCalled()
    api.emit('shutdown')
  })

  it('restores a cached accessory and still removes other stale ones', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [{ type: 'power', name: 'Zone One', zone: 1 }],
    })

    const platform = new ConcertPlatform(log, config, api)
    const uuid = api.hap.uuid.generate('concert-z1:power')
    const cached = {
      UUID: uuid,
      displayName: 'Old Name',
      context: { serialNumber: 'cached-serial-abc' },
      updateDisplayName: undefined as ((name: string) => void) | undefined,
      getService: jest.fn().mockReturnValue({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      }),
      addService: jest.fn(),
      on: jest.fn(),
    }
    cached.updateDisplayName = (name: string) => {
      cached.displayName = name
    }
    const cachedAccessory = cached as unknown as PlatformAccessory
    const stale = {
      UUID: 'uuid-stale',
      displayName: 'Stale',
      context: {},
    } as PlatformAccessory

    platform.configureAccessory(cachedAccessory)
    platform.configureAccessory(stale)
    api.emit('didFinishLaunching')

    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(api.updatePlatformAccessories).toHaveBeenCalled()
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      [stale],
    )
    expect(cached.displayName).toBe('Zone One')
    expect(cached.context).toEqual(expect.objectContaining({
      serialNumber: 'cached-serial-abc',
    }))
    expect(log.info).toHaveBeenCalledWith('Renamed accessory "Old Name" → "Zone One"')
    api.emit('shutdown')
  })

  it('removes stale cached accessories when the target changes', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig()

    const platform = new ConcertPlatform(log, config, api)
    const stale = {
      UUID: 'uuid-stale',
      displayName: 'Stale',
      context: {},
    } as PlatformAccessory
    platform.configureAccessory(stale)
    api.emit('didFinishLaunching')

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      [stale],
    )
    expect(api.registerPlatformAccessories).toHaveBeenCalled()
    api.emit('shutdown')
  })

  it('clears the poll timer on shutdown', async () => {
    jest.useFakeTimers()
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      options: { refreshRate: 5 },
    })

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')
    await Promise.resolve()
    const callsBefore = (ConcertClient.prototype.getPowerState as jest.Mock).mock.calls.length

    await jest.advanceTimersByTimeAsync(5_000)
    expect((ConcertClient.prototype.getPowerState as jest.Mock).mock.calls.length).toBeGreaterThan(callsBefore)

    api.emit('shutdown')
    const callsAfterShutdown = (ConcertClient.prototype.getPowerState as jest.Mock).mock.calls.length
    await jest.advanceTimersByTimeAsync(5_000)
    expect((ConcertClient.prototype.getPowerState as jest.Mock).mock.calls.length).toBe(callsAfterShutdown)
  })

  it('coalesces overlapping poll ticks onto one in-flight refresh', async () => {
    jest.useFakeTimers()
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      options: { refreshRate: 5 },
    })

    let resolvePower: ((value: boolean) => void) | undefined
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockImplementation(
      () => new Promise<boolean>((resolve) => {
        resolvePower = resolve
      }),
    )

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')
    await Promise.resolve()
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledTimes(1)

    // Timer fires while the launch refresh is still blocked on getPowerState.
    await jest.advanceTimersByTimeAsync(5_000)
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledTimes(1)
    expect(log.debug).toHaveBeenCalledWith(
      'Refresh (poll) coalesced; previous refresh still in flight',
    )

    resolvePower?.(false)
    // Fake timers: drain microtasks only (avoid setImmediate-based settleRefresh).
    await Promise.resolve()
    await Promise.resolve()
    api.emit('shutdown')
  })

  it('stores cached accessories via configureAccessory', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig()
    const platform = new ConcertPlatform(log, config, api)
    const accessory = { UUID: 'cached', displayName: 'Cached' } as PlatformAccessory
    platform.configureAccessory(accessory)
    expect(platform.accessories).toContain(accessory)
    api.emit('shutdown')
  })

  it('refreshes presets together so same-zone queries coalesce', async () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [
        { type: 'power', name: 'XR-8S Power', zone: 1 },
        { type: 'volumePreset', name: 'Quiet', zone: 1, volume: 30 },
        { type: 'volumePreset', name: 'Loud', zone: 1, volume: 57 },
      ],
    })
    jest.spyOn(ConcertClient.prototype, 'getLastPowerState').mockReturnValue(true)

    let concurrentVolumeQueries = 0
    let peakConcurrentVolumeQueries = 0
    jest.spyOn(ConcertClient.prototype, 'getVolume').mockImplementation(async () => {
      concurrentVolumeQueries += 1
      peakConcurrentVolumeQueries = Math.max(
        peakConcurrentVolumeQueries,
        concurrentVolumeQueries,
      )
      await Promise.resolve()
      concurrentVolumeQueries -= 1
      return 30
    })

    new ConcertPlatform(log, config, api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    // Sequential refresh would let each preset finish before the next started,
    // defeating the client's in-flight coalescing and costing one query each.
    expect(peakConcurrentVolumeQueries).toBe(2)
    api.emit('shutdown')
  })

  it('skips an accessory that cannot be constructed and keeps the rest', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [
        { type: 'power', name: 'XR-8S Power', zone: 1 },
        { type: 'volumePreset', name: 'Broken', zone: 1, volume: 57 },
      ],
    })
    // Simulate HAP rejecting one accessory's Switch service.
    const platformAccessory = api.platformAccessory as unknown as jest.Mock
    const buildAccessory = platformAccessory.getMockImplementation()!
    platformAccessory.mockImplementation((displayName: string, uuid: string) => {
      const accessory = buildAccessory(displayName, uuid)
      if (displayName === 'Broken') {
        accessory.getService = jest.fn(() => undefined)
        accessory.addService = jest.fn(() => {
          throw new Error('service name is invalid')
        })
      }
      return accessory
    })

    new ConcertPlatform(log, config, api)
    expect(() => api.emit('didFinishLaunching')).not.toThrow()

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Skipping accessory "Broken"'))
    // The healthy accessory is still registered.
    expect(api.registerPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      expect.arrayContaining([expect.objectContaining({ displayName: 'XR-8S Power' })]),
    )
    api.emit('shutdown')
  })

  it('reports the plugin version and target on startup', () => {
    const api = createMockApi()
    const log = createLog()

    new ConcertPlatform(log, validConfig(), api)
    api.emit('didFinishLaunching')

    // Without this line a bug report cannot say which build talked to what.
    expect(log.info).toHaveBeenCalledWith(
      expect.stringMatching(/^homebridge-concert v\d+\.\d+\.\d+.* → 198\.51\.100\.50:50000 \(/),
    )
    api.emit('shutdown')
  })

  it('notes when a cached accessory\'s receiver address has changed', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({ host: '198.51.100.60' })

    const platform = new ConcertPlatform(log, config, api)
    // Reachable only because the UUID no longer encodes the address: the same
    // accessory now matches across an IP change instead of being discarded.
    platform.configureAccessory({
      UUID: api.hap.uuid.generate('concert-z1:power'),
      displayName: 'XR-8S Power',
      context: { kind: 'power', zone: 1, host: '198.51.100.50', port: 50_000 },
      getService: jest.fn(() => ({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      })),
      addService: jest.fn(),
      on: jest.fn(),
    } as unknown as PlatformAccessory)

    api.emit('didFinishLaunching')

    expect(log.info).toHaveBeenCalledWith(
      'XR-8S Power: receiver address changed 198.51.100.50:50000 → 198.51.100.60:50000',
    )
    // The whole point: a moved receiver must not cost the user its HomeKit state.
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    api.emit('shutdown')
  })

  it('adopts an accessory cached under the old address-based UUID', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [{ type: 'volumePreset', name: 'XR-8S Volume', zone: 1, volume: 57 }],
    })

    const platform = new ConcertPlatform(log, config, api)
    // UUIDs used to be seeded with host:port. Replacing this accessory would cost
    // the user its room, scenes, and automations for no functional reason.
    const legacy = {
      UUID: api.hap.uuid.generate('concert-198.51.100.50:50000:z1:vol:57'),
      displayName: 'XR-8S Volume',
      context: { kind: 'volumePreset', zone: 1, volume: 57, serialNumber: 'legacy-serial' },
      getService: jest.fn(() => ({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      })),
      addService: jest.fn(),
      on: jest.fn(),
    } as unknown as PlatformAccessory

    platform.configureAccessory(legacy)
    api.emit('didFinishLaunching')

    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('Adopting cached accessory "XR-8S Volume" for z1:vol:57'),
    )
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(api.updatePlatformAccessories).toHaveBeenCalledWith([legacy])
    // The opaque serial is part of what HomeKit keys on; it must survive too.
    expect((legacy.context as { serialNumber?: string }).serialNumber).toBe('legacy-serial')
    expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('Skipping accessory'))
    api.emit('shutdown')
  })

  it('announces an adoption once, not on every restart', () => {
    const config = validConfig({
      accessories: [{ type: 'power', name: 'XR-8S Power', zone: 1 }],
    })
    const legacyUuid = 'uuid-concert-198.51.100.50:50000:z1:power'
    // Shared across both launches, exactly as the on-disk cache would be.
    const context: Record<string, unknown> = { kind: 'power', zone: 1 }
    const makeCached = () => ({
      UUID: legacyUuid,
      displayName: 'XR-8S Power',
      get context() {
        return context
      },
      set context(next: Record<string, unknown>) {
        Object.assign(context, next)
      },
      getService: jest.fn(() => ({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      })),
      addService: jest.fn(),
      on: jest.fn(),
    } as unknown as PlatformAccessory)

    const firstApi = createMockApi()
    const firstLog = createLog()
    const first = new ConcertPlatform(firstLog, config, firstApi)
    first.configureAccessory(makeCached())
    firstApi.emit('didFinishLaunching')

    expect(firstLog.info).toHaveBeenCalledWith(
      expect.stringContaining('registered by an earlier version'),
    )
    firstApi.emit('shutdown')

    // A HAP UUID is immutable, so the accessory keeps its legacy UUID and is
    // re-adopted forever. The notice must not be repeated every launch.
    const secondApi = createMockApi()
    const secondLog = createLog()
    const second = new ConcertPlatform(secondLog, config, secondApi)
    second.configureAccessory(makeCached())
    secondApi.emit('didFinishLaunching')

    expect(secondLog.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Adopting cached accessory'),
    )
    expect(secondLog.debug).toHaveBeenCalledWith(
      expect.stringContaining('identity predates the current scheme'),
    )
    expect(secondApi.unregisterPlatformAccessories).not.toHaveBeenCalled()
    secondApi.emit('shutdown')
  })

  it('adopts each cached accessory at most once', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [
        { type: 'volumePreset', name: 'Quiet', zone: 1, volume: 30 },
        { type: 'volumePreset', name: 'Loud', zone: 1, volume: 57 },
      ],
    })

    const platform = new ConcertPlatform(log, config, api)
    const makeLegacy = (volume: number) => ({
      UUID: api.hap.uuid.generate(`concert-198.51.100.50:50000:z1:vol:${volume}`),
      displayName: `Legacy ${volume}`,
      context: { kind: 'volumePreset', zone: 1, volume },
      getService: jest.fn(() => ({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      })),
      addService: jest.fn(),
      on: jest.fn(),
      updateDisplayName: jest.fn(),
    } as unknown as PlatformAccessory)

    const quiet = makeLegacy(30)
    const loud = makeLegacy(57)
    platform.configureAccessory(quiet)
    platform.configureAccessory(loud)
    api.emit('didFinishLaunching')

    // Presets differ only by target, so identity matching must not cross them.
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect((quiet.context as { volume?: number }).volume).toBe(30)
    expect((loud.context as { volume?: number }).volume).toBe(57)
    api.emit('shutdown')
  })

  it('still removes a cached accessory that no longer matches any config entry', () => {
    const api = createMockApi()
    const log = createLog()
    const config = validConfig({
      accessories: [{ type: 'power', name: 'XR-8S Power', zone: 1 }],
    })

    const platform = new ConcertPlatform(log, config, api)
    // A preset the user deleted: identity matching must not resurrect it.
    const removed = {
      UUID: 'uuid-legacy-vol',
      displayName: 'Deleted Preset',
      context: { kind: 'volumePreset', zone: 1, volume: 99 },
    } as unknown as PlatformAccessory

    platform.configureAccessory(removed)
    api.emit('didFinishLaunching')

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-concert',
      'Concert',
      [removed],
    )
    api.emit('shutdown')
  })

  it('makes an accessory with no handler read as No Response', () => {
    const api = createMockApi()
    const log = createLog()
    const onChar = {
      onGet: jest.fn().mockReturnThis(),
      onSet: jest.fn().mockReturnThis(),
    }
    // Restored from disk, so the Switch service is already there. HAP then
    // rejects a characteristic on it and the handler cannot finish building.
    const switchService = {
      setCharacteristic: jest.fn(() => {
        throw new Error('characteristic value is invalid')
      }),
      getCharacteristic: jest.fn(() => onChar),
      updateCharacteristic: jest.fn(),
    }
    const platform = new ConcertPlatform(log, validConfig(), api)
    platform.configureAccessory({
      UUID: api.hap.uuid.generate('concert-z1:power'),
      displayName: 'XR-8S Power',
      context: { kind: 'power', zone: 1 },
      getService: jest.fn((service: string) => (service === 'Switch'
        ? switchService
        : { setCharacteristic: jest.fn().mockReturnThis() })),
      addService: jest.fn(),
      on: jest.fn(),
    } as unknown as PlatformAccessory)

    api.emit('didFinishLaunching')

    // The fixture only covers this path if the handler really did fail to build.
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Skipping accessory'))
    // HAP answers a read with the value deserialized from its cache when no get
    // handler is registered, so without this the switch would serve a stale
    // value instead of showing a fault.
    const failingGet = onChar.onGet.mock.calls.at(-1)?.[0] as () => unknown
    expect(failingGet).toBeDefined()
    expect(() => failingGet()).toThrow()
    api.emit('shutdown')
  })

  it('adds the Switch service before registering a brand-new accessory', () => {
    const api = createMockApi()
    const log = createLog()
    const onChar = {
      onGet: jest.fn().mockReturnThis(),
      onSet: jest.fn().mockReturnThis(),
    }
    const services = new Map<string, unknown>()
    const addService = jest.fn((service: string, name: string) => {
      const added = {
        displayName: name,
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn(() => onChar),
        updateCharacteristic: jest.fn(),
      }
      services.set(service, added)
      return added
    })
    // HAP rejects a characteristic on AccessoryInformation, so the handler
    // throws before the point where it would have added the Switch itself.
    services.set('AccessoryInformation', {
      setCharacteristic: jest.fn(() => {
        throw new Error('characteristic value is invalid')
      }),
    })
    // Faithful to a real PlatformAccessory: a new one has no Switch service
    // until something adds it, and `getService` only finds it afterwards.
    ;(api.platformAccessory as unknown as jest.Mock).mockImplementation(
      (displayName: string, uuid: string) => ({
        displayName,
        UUID: uuid,
        context: {},
        getService: jest.fn((service: string) => services.get(service)),
        addService,
        on: jest.fn(),
      }),
    )

    new ConcertPlatform(log, validConfig(), api)
    api.emit('didFinishLaunching')

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Skipping accessory'))
    // Registered, so HomeKit keeps the accessory and whatever the user does with
    // it, and with the Switch already in place rather than the empty tile a
    // bare AccessoryInformation produces.
    expect(api.registerPlatformAccessories).toHaveBeenCalled()
    expect(addService).toHaveBeenCalledWith('Switch', 'XR-8S Power')
    expect(addService.mock.invocationCallOrder[0]).toBeLessThan(
      (api.registerPlatformAccessories as jest.Mock).mock.invocationCallOrder[0],
    )
    const failingGet = onChar.onGet.mock.calls.at(-1)?.[0] as () => unknown
    expect(failingGet).toBeDefined()
    expect(() => failingGet()).toThrow()
    api.emit('shutdown')
  })

  it('does not start polling when no accessory could be set up', () => {
    const api = createMockApi()
    const log = createLog()
    const platformAccessory = api.platformAccessory as unknown as jest.Mock
    platformAccessory.mockImplementation(() => {
      throw new Error('HAP rejected the accessory')
    })

    new ConcertPlatform(log, validConfig(), api)
    api.emit('didFinishLaunching')

    // Announcing a poll interval that nothing polls sends the operator hunting.
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('Polling accessory state'))
    expect(log.info).not.toHaveBeenCalledWith('Platform ready')
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('nothing will be polled'))
    api.emit('shutdown')
  })

  it('closes the client on shutdown', () => {
    const api = createMockApi()
    const log = createLog()
    const close = jest.spyOn(ConcertClient.prototype, 'close')

    new ConcertPlatform(log, validConfig(), api)
    api.emit('didFinishLaunching')
    api.emit('shutdown')

    expect(close).toHaveBeenCalled()
  })

  it('reads power for a zone that has presets but no power switch', async () => {
    const api = createMockApi()
    const log = createLog()
    new ConcertPlatform(log, validConfig({
      accessories: [
        { type: 'power', name: 'Main Power', zone: 1 },
        { type: 'volumePreset', name: 'Zone 2 Volume', zone: 2, volume: 30 },
      ],
    }), api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    // Zone 1 through its switch, zone 2 through the check. Without the check a
    // zone 2 preset cannot tell standby from a failed query.
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledWith(1, 'poll')
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledWith(2, 'poll')
    api.emit('shutdown')
  })

  it('reads power for a presets-only config', async () => {
    const api = createMockApi()
    const log = createLog()
    new ConcertPlatform(log, validConfig({
      accessories: [
        { type: 'volumePreset', name: 'Volume 40', zone: 1, volume: 40 },
        { type: 'sourcePreset', name: 'CD', zone: 1, source: 'CD' },
      ],
    }), api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledTimes(1)
    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledWith(1, 'poll')
    api.emit('shutdown')
  })

  it('does not add a power check for a zone that has a power switch', async () => {
    const api = createMockApi()
    const log = createLog()
    new ConcertPlatform(log, validConfig({
      accessories: [
        { type: 'power', name: 'Power', zone: 1 },
        { type: 'volumePreset', name: 'Volume 40', zone: 1, volume: 40 },
      ],
    }), api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    expect(ConcertClient.prototype.getPowerState).toHaveBeenCalledTimes(1)
    api.emit('shutdown')
  })

  it('keeps a failed power check out of the warning log', async () => {
    const api = createMockApi()
    const log = createLog()
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockRejectedValue(new Error('no reply'))
    new ConcertPlatform(log, validConfig({
      accessories: [{ type: 'volumePreset', name: 'Volume 40', zone: 1, volume: 40 }],
    }), api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    // The preset's own poll reports the receiver; the check only feeds it.
    expect(log.debug).toHaveBeenCalledWith('Zone 1 power check failed: no reply')
    expect(log.error).not.toHaveBeenCalled()
    expect(ConcertClient.prototype.getVolume).toHaveBeenCalled()
    api.emit('shutdown')
  })

  it('starts only the first Concert platform on one Homebridge', () => {
    const api = createMockApi()
    const log = createLog()
    const secondLog = createLog()
    new ConcertPlatform(log, validConfig(), api)
    new ConcertPlatform(secondLog, validConfig({ name: 'Second' }), api)

    // Identity no longer includes the address, so a second block would collide
    // on every UUID. It must not touch the first platform's accessories either.
    expect(secondLog.error).toHaveBeenCalledWith(
      expect.stringContaining('Only one Concert platform is supported per Homebridge'),
    )
    expect(api.on).toHaveBeenCalledTimes(2)
    api.emit('didFinishLaunching')
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    api.emit('shutdown')
  })

  it('escapes cached names before logging them', () => {
    const api = createMockApi()
    const log = createLog()
    const platform = new ConcertPlatform(log, validConfig({
      host: '192.0.2.20',
      accessories: [{ type: 'power', name: 'Zone One', zone: 1 }],
    }), api)
    const cached = {
      UUID: api.hap.uuid.generate('concert-z1:power'),
      displayName: 'Old\nforged line',
      context: { kind: 'power', zone: 1, host: '192.0.2.10', port: 50_000 },
      updateDisplayName: undefined as ((name: string) => void) | undefined,
      getService: jest.fn(() => ({
        setCharacteristic: jest.fn().mockReturnThis(),
        getCharacteristic: jest.fn().mockReturnValue({
          onGet: jest.fn().mockReturnThis(),
          onSet: jest.fn().mockReturnThis(),
        }),
        updateCharacteristic: jest.fn(),
      })),
      addService: jest.fn(),
      on: jest.fn(),
    }
    cached.updateDisplayName = (name: string) => {
      cached.displayName = name
    }
    platform.configureAccessory(cached as unknown as PlatformAccessory)
    api.emit('didFinishLaunching')

    // The cache is outside our control; a newline in it must not forge a line.
    expect(log.info).toHaveBeenCalledWith(
      'Old�forged line: receiver address changed 192.0.2.10:50000 → 192.0.2.20:50000',
    )
    expect(log.info).toHaveBeenCalledWith('Renamed accessory "Old�forged line" → "Zone One"')
    api.emit('shutdown')
  })

  it('feeds client exchanges into the PagerDuty signal', async () => {
    const noteReply = jest.spyOn(ConcertSignals.prototype, 'noteReply').mockImplementation(() => undefined)
    const noteUnreachable = jest.spyOn(ConcertSignals.prototype, 'noteUnreachable')
      .mockImplementation(() => undefined)
    jest.spyOn(PagerDutySignals.prototype, 'close').mockImplementation(() => undefined)
    // Stand in for the receiver: report through the client's own hook, the way
    // a real exchange does, so the platform's wiring is what is under test.
    jest.spyOn(ConcertClient.prototype, 'getPowerState').mockImplementation(function (
      this: ConcertClient,
    ) {
      const { onExchange } = this as unknown as { onExchange?: (result: ExchangeResult) => void }
      // Different counts, so swapped branches in the wiring cannot pass.
      onExchange?.('reply')
      onExchange?.('reply')
      onExchange?.('unreachable')
      return Promise.resolve(true)
    })
    const api = Object.assign(createMockApi(), { user: { storagePath: () => 'hb-storage' } })
    const log = createLog()
    new ConcertPlatform(log, validConfig({ options: { pagerdutySignals: true } }), api)
    api.emit('didFinishLaunching')
    await settleRefresh()

    expect(noteReply).toHaveBeenCalledTimes(2)
    expect(noteUnreachable).toHaveBeenCalledTimes(1)
    api.emit('shutdown')
  })

  describe('a change made with the remote or the front panel', () => {
    /** A running platform with one CD switch, after its first poll. */
    async function running(): Promise<{ platform: ConcertPlatform, reads: jest.SpyInstance, announce: () => void, api: TestApi }> {
      const api = createMockApi()
      const platform = new ConcertPlatform(createLog(), validConfig({
        accessories: [{ type: 'sourcePreset', name: 'CD', zone: 1, source: 'cd' }],
      }), api)
      api.emit('didFinishLaunching')
      await jest.advanceTimersByTimeAsync(0)
      const { client } = platform as unknown as {
        client: { onAnnounced?: () => void, unacceptedDialMs: number }
      }
      // The queries are stubbed, so the connection they would have opened is too.
      client.unacceptedDialMs = 0
      return {
        platform,
        reads: jest.mocked(ConcertClient.prototype.getSource) as unknown as jest.SpyInstance,
        announce: () => client.onAnnounced?.(),
        api,
      }
    }

    beforeEach(() => {
      jest.useFakeTimers({ now: 0 })
    })

    it('is looked for when HomeKit reads a switch, as when the Home app is opened', async () => {
      const { platform, reads } = await running()
      await jest.advanceTimersByTimeAsync(READ_REFRESH_GAP_MS)
      const before = reads.mock.calls.length

      platform.refreshOnRead()
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(0)
      expect(reads).toHaveBeenCalledTimes(before + 1)

      // The Home app reads every tile, and a home hub reads often.
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(0)
      expect(reads).toHaveBeenCalledTimes(before + 1)

      await jest.advanceTimersByTimeAsync(READ_REFRESH_GAP_MS)
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(0)
      expect(reads).toHaveBeenCalledTimes(before + 2)
    })

    it('is looked for as soon as the gap is over when HomeKit reads right after a walk', async () => {
      const { platform, reads } = await running()
      const before = reads.mock.calls.length

      // Changed after the poll at launch, and then the Home app is opened.
      await jest.advanceTimersByTimeAsync(1_000)
      platform.refreshOnRead()
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(1_000)
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(READ_REFRESH_GAP_MS - 2_001)
      expect(reads).toHaveBeenCalledTimes(before)
      await jest.advanceTimersByTimeAsync(1)
      expect(reads).toHaveBeenCalledTimes(before + 1)

      // All of them share that one walk.
      await jest.advanceTimersByTimeAsync(3 * READ_REFRESH_GAP_MS)
      expect(reads).toHaveBeenCalledTimes(before + 1)
    })

    it('is looked for after the newest walk when another one ran since the first read', async () => {
      const { platform, reads } = await running()
      await jest.advanceTimersByTimeAsync(1_000)
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(2_000)
      platform.requestRefresh()
      await jest.advanceTimersByTimeAsync(1_000)
      const before = reads.mock.calls.length

      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(READ_REFRESH_GAP_MS - 1_001)
      expect(reads).toHaveBeenCalledTimes(before)
      await jest.advanceTimersByTimeAsync(1)
      expect(reads).toHaveBeenCalledTimes(before + 1)
    })

    it('is read once the receiver has announced it and gone quiet', async () => {
      const { reads, announce } = await running()
      const before = reads.mock.calls.length

      // Turning the volume knob announces every step.
      for (let step = 0; step < 5; step += 1) {
        announce()
        await jest.advanceTimersByTimeAsync(ANNOUNCED_SETTLE_MS - 1)
      }
      expect(reads).toHaveBeenCalledTimes(before)
      await jest.advanceTimersByTimeAsync(1)
      expect(reads).toHaveBeenCalledTimes(before + 1)
    })

    it('is not read after Homebridge began to stop', async () => {
      const { platform, reads, announce, api } = await running()
      const before = reads.mock.calls.length
      announce()
      platform.refreshOnRead()
      api.emit('shutdown')
      platform.refreshOnRead()
      expect(jest.getTimerCount()).toBe(0)
      await jest.advanceTimersByTimeAsync(ANNOUNCED_SETTLE_MS + READ_REFRESH_GAP_MS)
      platform.refreshOnRead()
      await jest.advanceTimersByTimeAsync(READ_REFRESH_GAP_MS)
      expect(reads).toHaveBeenCalledTimes(before)
    })
  })
})

describe('ConcertPlatform in an outage', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it.each([
    ['refuses connections', () => Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' })],
    ['accepts none', () => undefined],
  ])('opens no extra connection for reads right after a poll when the receiver %s', async (_name, failure) => {
    jest.useFakeTimers({ now: 0 })
    const dial = jest.spyOn(net, 'createConnection').mockImplementation((() => {
      const socket = Object.assign(new EventEmitter(), { write: () => true, destroy: () => undefined })
      const error = failure()
      if (error !== undefined) {
        void Promise.resolve().then(() => socket.emit('error', error))
      }
      return socket
    }) as unknown as typeof net.createConnection)
    // One query per walk, so that nothing but the read itself holds it back.
    const api = createMockApi()
    const platform = new ConcertPlatform(createLog(), validConfig(), api)
    api.emit('didFinishLaunching')
    await advanceInSteps(1_000)
    platform.refreshOnRead()
    await advanceInSteps(DEFAULT_REFRESH_RATE_SEC * 1_000 / 2)
    expect(dial).toHaveBeenCalledTimes(1 + STATE_QUERY_RETRIES)
    api.emit('shutdown')
  })

  it('opens no extra connection for a read once a command has found the receiver gone', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    const dial = jest.spyOn(net, 'createConnection').mockImplementation(receiver.createConnection)
    const api = createMockApi()
    const platform = new ConcertPlatform(createLog(), validConfig(), api)
    api.emit('didFinishLaunching')
    await advanceInSteps(500)
    receiver.isReachable = false

    platform.refreshOnRead()
    const { client } = platform as unknown as { client: ConcertClient }
    const write = client.setPower(false, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch(() => undefined)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    await write
    const dials = dial.mock.calls.length
    await advanceInSteps(4 * READ_REFRESH_GAP_MS)
    expect(dial).toHaveBeenCalledTimes(dials)
    api.emit('shutdown')
  })

  it('reports No Response after the same number of polls when each one joins the walk of a read', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    jest.spyOn(net, 'createConnection').mockImplementation(receiver.createConnection)
    const log = createLog()
    const api = createMockApi()
    const platform = new ConcertPlatform(log, validConfig({
      accessories: [
        { type: 'power', name: 'Power', zone: 1 },
        { type: 'volumePreset', name: 'Volume', zone: 1, volume: 40 },
      ],
    }), api)
    api.emit('didFinishLaunching')
    await advanceInSteps(1_000)
    receiver.isReachable = false

    // Power has just failed, and volume is being asked, when the poll comes.
    const powerFailsAfterMs = 2 * DEFAULT_REQUEST_TIMEOUT_MS + STATE_QUERY_RETRY_MS
    for (let poll = 1; poll <= POLL_FAILURES_BEFORE_UNKNOWN; poll++) {
      await advanceInSteps(poll * DEFAULT_REFRESH_RATE_SEC * 1_000 - powerFailsAfterMs - 1_000 - Date.now())
      platform.refreshOnRead()
      await advanceInSteps(powerFailsAfterMs + 1_000)
    }
    await advanceInSteps(2 * powerFailsAfterMs)
    for (const name of ['Power', 'Volume']) {
      expect(log.warn).toHaveBeenCalledWith(
        `${name}: state unknown after ${POLL_FAILURES_BEFORE_UNKNOWN} failed polls; reporting No Response`,
      )
    }
    api.emit('shutdown')
  })

  it('pages after the same number of polls, however often HomeKit reads a switch', async () => {
    jest.useFakeTimers({ now: 0 })
    jest.spyOn(net, 'createConnection').mockImplementation((() => {
      const socket = Object.assign(new EventEmitter(), { write: () => true, destroy: () => undefined })
      void Promise.resolve().then(() => socket.emit(
        'error',
        Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }),
      ))
      return socket
    }) as unknown as typeof net.createConnection)
    const write = jest.spyOn(PagerDutySignals.prototype, 'write').mockImplementation(() => undefined)
    jest.spyOn(PagerDutySignals.prototype, 'close').mockImplementation(() => undefined)
    const api = Object.assign(createMockApi(), { user: { storagePath: () => 'hb-storage' } })
    const platform = new ConcertPlatform(
      createLog(),
      validConfig({ options: { pagerdutySignals: true } }),
      api,
    )
    api.emit('didFinishLaunching')

    // The first poll runs at launch. Reads fall between the polls.
    const readEveryMs = 60_000
    const pagesAtMs = (UNREACHABLE_POLLS_BEFORE_PAGE - 1) * DEFAULT_REFRESH_RATE_SEC * 1_000
    for (let elapsed = 0; elapsed < pagesAtMs; elapsed += 1_000) {
      if (elapsed % readEveryMs === readEveryMs / 2) {
        platform.refreshOnRead()
      }
      await jest.advanceTimersByTimeAsync(1_000)
    }
    expect(write).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(5_000)
    expect(write).toHaveBeenCalledWith('receiver-offline', expect.objectContaining({ active: true }))
    api.emit('shutdown')
  })
})
