/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Shared HAP doubles for accessory tests.
 */

export const HAPStatus = {
  SUCCESS: 0,
  SERVICE_COMMUNICATION_FAILURE: -70402,
  INVALID_VALUE_IN_REQUEST: -70410,
} as const

export class FakeHapStatusError extends Error {
  constructor(readonly status: number) {
    super(`HapStatusError:${status}`)
    this.name = 'HapStatusError'
  }
}

/** Create a Switch whose On characteristic handles writes in the order HAP does. */
export function createFakeSwitch(cachedValue = false) {
  /** What HAP holds, and what other controllers were told. */
  const state = {
    value: cachedValue,
    status: HAPStatus.SUCCESS as number,
    /** Values sent to controllers. HAP sends one only when the value changes. */
    events: [] as boolean[],
  }
  const store = (value: boolean): void => {
    if (value !== state.value) {
      state.events.push(value)
    }
    state.value = value
  }

  const onChar = {
    /** The value HAP holds, as on a real Characteristic. */
    get value(): boolean {
      return state.value
    },
    onGet: jest.fn().mockReturnThis(),
    onSet: jest.fn().mockReturnThis(),
    /**
     * A HomeKit write. HAP stores the requested value once the handler
     * returns, over anything the handler pushed, so only a handler that throws
     * refuses a write. With no handler at all, HAP accepts the write.
     */
    write: async (value: boolean): Promise<void> => {
      const handler = onChar.onSet.mock.calls.at(-1)?.[0] as
        ((value: boolean) => Promise<void>) | undefined
      try {
        await handler?.(value)
      } catch (error) {
        state.status = error instanceof FakeHapStatusError
          ? error.status
          : HAPStatus.SERVICE_COMMUNICATION_FAILURE
        throw error
      }
      state.status = HAPStatus.SUCCESS
      store(value)
    },
    /**
     * A HomeKit read. Throws when the switch reports No Response. With no
     * handler, HAP answers from its cache.
     */
    read: (): boolean => {
      const handler = onChar.onGet.mock.calls.at(-1)?.[0] as (() => boolean) | undefined
      return handler ? handler() : state.value
    },
  }

  const switchService = {
    setCharacteristic: jest.fn().mockReturnThis(),
    getCharacteristic: jest.fn().mockReturnValue(onChar),
    // An Error sets the status and leaves the stored value alone, as HAP does.
    updateCharacteristic: jest.fn((_name: string, value: boolean | FakeHapStatusError) => {
      if (value instanceof FakeHapStatusError) {
        state.status = value.status
        return
      }
      state.status = HAPStatus.SUCCESS
      store(value)
    }),
  }

  return { state, onChar, switchService }
}

/** Values pushed to HomeKit are deferred a macrotask so HAP cannot store over them. */
export async function flushDeferredUpdates(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Let fake time pass in small steps so the microtask chains between a timeout,
 * its retry, and the next socket all get a chance to run.
 */
export async function advanceInSteps(totalMs: number, stepMs = 50): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await jest.advanceTimersByTimeAsync(stepMs)
  }
}
