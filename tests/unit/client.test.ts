/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import { EventEmitter } from 'node:events'
import type net from 'node:net'

import {
  ConcertClient,
  isReceiverNotReadyError,
  isReceiverWaking,
} from '../../src/api/client'
import {
  ClientClosedError,
  ConnectionError,
  ProtocolError,
  SupersededError,
} from '../../src/errors'
import {
  ANSWER_INVALID_STATE,
  ANSWER_OK,
  COMMAND_RC5,
  COMMAND_SOURCE,
  COMMAND_VOLUME,
  FRAME_START,
  POWER_ON,
  RC5_POWER_OFF,
  RC5_POWER_ON,
  RC5_SYSTEM_ZONE1,
  buildPowerOn,
  resolveSourceDefinition,
} from '../../src/api/protocol'
import {
  DEFAULT_CONTROL_PORT,
  DEFAULT_REQUEST_RESEND_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HOMEKIT_WRITE_BUDGET_MS,
  MAX_RESPONSE_BUFFER_BYTES,
  POWER_CONFIRM_TIMEOUT_MS,
  POWER_STATE_TTL_MS,
  QUERY_BREAKER_FAILURE_THRESHOLD,
  RECONNECT_RESERVE_MS,
  SET_SETTLE_MS,
  SET_VERIFY_ATTEMPTS,
  STATE_QUERY_RETRIES,
  STATE_QUERY_RETRY_MS,
  WAKE_RETRY_INTERVAL_MS,
  WAKE_RETRY_TIMEOUT_MS,
} from '../../src/settings'
import { FakeReceiver } from './fake-receiver'

class FakeSocket extends EventEmitter {
  destroyed = false
  written: Buffer[] = []

  write(data: Buffer, callback?: (error?: Error | null) => void): boolean {
    this.written.push(Buffer.from(data))
    callback?.(null)
    return true
  }

  destroy(): void {
    this.destroyed = true
    this.emit('close')
  }
}

/**
 * One socket per dial. Each write is answered with the next scripted buffer,
 * including a write that reuses a socket the client kept open.
 */
function createScriptedConnection(replies: readonly Buffer[]): {
  createConnection: jest.Mock
  written: Buffer[]
} {
  const written: Buffer[] = []
  let index = 0
  const createConnection = jest.fn(() => {
    const socket = new FakeSocket()
    const write = socket.write.bind(socket)
    socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
      const copy = Buffer.from(data)
      const ok = write(copy, callback)
      written.push(copy)
      const reply = replies[index]
      index += 1
      if (reply) {
        queueMicrotask(() => socket.emit('data', reply))
      }
      return ok
    }
    queueMicrotask(() => socket.emit('connect'))
    return socket as unknown as net.Socket
  })
  return { createConnection, written }
}

/**
 * Let fake time pass in small steps so the microtask chains between a timeout,
 * its retry, and the next socket all get a chance to run. Advancing the whole
 * span in one call can fire a later timer before an earlier chain has settled.
 */
async function advanceInSteps(totalMs: number, stepMs = 50): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await jest.advanceTimersByTimeAsync(stepMs)
  }
}

describe('ConcertClient', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('reuses one TCP connection across queries', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    expect(socket.written[0]).toEqual(Buffer.from([0x21, 0x01, 0x00, 0x01, 0xf0, 0x0d]))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))

    await expect(pending).resolves.toBe(true)
    expect(socket.destroyed).toBe(false)
    expect(createConnection).toHaveBeenCalledTimes(1)

    const again = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))
    await expect(again).resolves.toBe(false)
  })

  it('does not treat an idle status frame as the answer to the next query', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const first = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
    await expect(first).resolves.toBe(true)

    // The receiver pushes standby while nothing is in flight. That frame must
    // not become the result of the next query.
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))

    const second = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
    await expect(second).resolves.toBe(true)
  })

  it('sends RC5 power-on and standby on one connection', async () => {
    const { createConnection, written } = createScriptedConnection([
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_ON, 0x0d]),
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_OFF, 0x0d]),
    ])

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.powerOn()).resolves.toBeUndefined()
    await expect(client.powerStandby()).resolves.toBeUndefined()
    expect(createConnection).toHaveBeenCalledTimes(1)
    expect([...written[0]]).toEqual([0x21, 0x01, COMMAND_RC5, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_ON, 0x0d])
    expect([...written[1]]).toEqual([0x21, 0x01, COMMAND_RC5, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_OFF, 0x0d])
  })

  it('accepts a Power status frame after an RC5 set (additional status message)', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.powerStandby()
    await new Promise((resolve) => setImmediate(resolve))
    // Only the following Power status arrives (RC5 ack omitted).
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))
    await expect(pending).resolves.toBeUndefined()
  })

  it('throws ProtocolError on a non-OK answer code', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([0x21, 0x01, 0x00, 0x83, 0x00, 0x0d]))
        })
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.setPower(true)).rejects.toBeInstanceOf(ProtocolError)
  })

  it('ignores unmatched frames then accepts a matching power response', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    // Wrong command (0x0A), then correct power response.
    socket.emit('data', Buffer.from([
      0x21, 0x01, 0x0a, ANSWER_OK, 0x01, 0x01, 0x0d,
      0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d,
    ]))

    await expect(pending).resolves.toBe(true)
  })

  it('throws ConnectionError when the socket errors', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED')))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getPowerState()).rejects.toBeInstanceOf(ConnectionError)
  })

  it('absorbs a late socket error after the request has settled', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
    await expect(pending).resolves.toBe(true)

    // Node rethrows an 'error' event that nothing is listening for, which would
    // take down the Homebridge process.
    expect(() => socket.emit('error', new Error('late ECONNRESET'))).not.toThrow()
  })

  it('wraps a synchronous createConnection failure in ConnectionError', async () => {
    const createConnection = jest.fn(() => {
      throw new TypeError('invalid connect options')
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getPowerState()).rejects.toBeInstanceOf(ConnectionError)
    expect(createConnection).toHaveBeenCalledTimes(1 + STATE_QUERY_RETRIES)
  })

  it('unwraps a bracketed IPv6 host before connecting', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '[fe80::1]',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))

    await expect(pending).resolves.toBe(true)
    // net resolves `host` through dns.lookup, which never strips brackets.
    expect(createConnection).toHaveBeenCalledWith({ host: 'fe80::1', port: DEFAULT_CONTROL_PORT })
  })

  it('stops dialing an unreachable receiver after repeated query failures', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED')))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    for (let attempt = 0; attempt < QUERY_BREAKER_FAILURE_THRESHOLD; attempt++) {
      await expect(client.getPowerState()).rejects.toBeInstanceOf(ConnectionError)
    }
    const dialsBeforeBreaker = createConnection.mock.calls.length

    // The breaker is now open: further polls fail fast without touching the network.
    await expect(client.getPowerState()).rejects.toThrow(/pausing polls/)
    expect(createConnection).toHaveBeenCalledTimes(dialsBeforeBreaker)
  })

  it('pauses the re-reads that HomeKit sets off on their own, so that a poll still dials', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', new Error('connect EHOSTUNREACH')))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host: '192.0.2.10',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    for (let attempt = 0; attempt < QUERY_BREAKER_FAILURE_THRESHOLD; attempt++) {
      await expect(client.getPowerState(1, 'post-set')).rejects.toBeInstanceOf(ConnectionError)
    }
    const dials = createConnection.mock.calls.length

    await expect(client.getPowerState(1, 'post-set')).rejects.toMatchObject({ paused: true })
    expect(createConnection).toHaveBeenCalledTimes(dials)
    // The polls count toward the offline page, so none may be skipped for this.
    await expect(client.getPowerState(1, 'poll')).rejects.toMatchObject({ paused: false })
    expect(createConnection.mock.calls.length).toBeGreaterThan(dials)
    client.close()
  })

  it('still allows sets while the breaker is open, and resumes polling after one works', async () => {
    let unreachable = true
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      if (unreachable) {
        queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED')))
        return socket as unknown as net.Socket
      }
      const write = socket.write.bind(socket)
      socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
        const ok = write(data, callback)
        // A Power status frame satisfies both an RC5 set and a power query.
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
        })
        return ok
      }
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    for (let attempt = 0; attempt < QUERY_BREAKER_FAILURE_THRESHOLD; attempt++) {
      await expect(client.getPowerState()).rejects.toBeInstanceOf(ConnectionError)
    }
    await expect(client.getPowerState()).rejects.toThrow(/pausing polls/)

    // A HomeKit action is deliberate and must never be refused by the breaker.
    unreachable = false
    await expect(client.setPower(true)).resolves.toBeUndefined()

    // Proof of reachability reopens the poll path.
    await expect(client.getPowerState()).resolves.toBe(true)
  })

  it('fails in-flight and subsequent requests once closed', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = expect(client.getPowerState()).rejects.toThrow(/closed/)
    await new Promise((resolve) => setImmediate(resolve))

    // Shutdown must not leave HomeKit waiting out the full request timeout.
    client.close()
    await pending
    expect(socket.destroyed).toBe(true)

    await expect(client.getPowerState()).rejects.toThrow(/closed/)
  })

  it('bounds a set and its verification by the caller timeout', async () => {
    jest.useFakeTimers()
    // Never answers: every attempt can only end in a timeout.
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 5_000,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const started = Date.now()
    let settledAt = 0
    const pending = client.setVolume(57, 1, { timeoutMs: 1_000 })
      .catch((error: unknown) => {
        settledAt = Date.now()
        return error
      })
    await advanceInSteps(4_000, 100)

    expect(await pending).toBeInstanceOf(ConnectionError)
    // Unbounded, the 5s request plus two verification rounds would take ~29s.
    expect(settledAt - started).toBeLessThan(2_000)
  })

  it('counts time queued behind other commands against a set timeout', async () => {
    jest.useFakeTimers()
    // Never answers, so the query holds the lock for its whole request timeout.
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '192.0.2.10',
      requestTimeoutMs: 5_000,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const blockingQuery = client.getVolume(1).catch(() => undefined)
    const started = Date.now()
    let settledAt = 0
    const pending = client.setSource('cd', 1, { timeoutMs: 1_000 })
      .catch((error: unknown) => {
        settledAt = Date.now()
        return error
      })
    await advanceInSteps(2_000, 100)

    expect(await pending).toBeInstanceOf(ConnectionError)
    expect(settledAt - started).toBeLessThan(1_500)

    await advanceInSteps(12_000, 500)
    await blockingQuery
  })

  it('does not accept a power-on confirmed by a standby status frame', async () => {
    jest.useFakeTimers()
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => {
          // Answer code OK, but the payload says the zone is still in standby.
          socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))
        })
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    // Treating that as success would cache the inverse of reality, which then
    // drives the presets' standby handling.
    const pending = expect(client.setPower(true, 1, { timeoutMs: 400 }))
      .rejects.toBeInstanceOf(ConnectionError)
    await advanceInSteps(1_200, 50)
    await pending
    expect(client.getLastPowerState(1)).not.toBe(true)
  })

  it('accepts a power-on confirmed by an agreeing status frame', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
        })
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.setPower(true, 1)).resolves.toBeUndefined()
    expect(client.getLastPowerState(1)).toBe(true)
  })

  it('expires a cached power state so an absent receiver cannot look confirmed', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState(1)
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))
    await expect(pending).resolves.toBe(false)
    expect(client.getLastPowerState(1)).toBe(false)

    // Without expiry, a preset that skips its own query while the zone is in
    // standby would keep re-confirming Off forever once the unit went away.
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + POWER_STATE_TTL_MS + 1)
    expect(client.getLastPowerState(1)).toBeUndefined()
  })

  it('rejects an out-of-range zone rather than silently using zone 1', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })

    await expect(client.getPowerState(3)).rejects.toBeInstanceOf(RangeError)
  })

  it('does not spend the wake window re-dialing a host that is not there', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const refused = new ConnectionError('Connection to 198.51.100.50:50000 failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    })
    const setVolume = jest.spyOn(client, 'setVolume').mockRejectedValue(refused)

    // A refused connection is not a waking receiver; looping for 60s is pointless.
    await expect(client.setVolumeWhenReady(57, 1)).rejects.toBeInstanceOf(ConnectionError)
    expect(setVolume).toHaveBeenCalledTimes(1)
  })

  it('truncates a large partial response in the timeout message', async () => {
    jest.useFakeTimers()
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        // Start bytes with no valid frame behind them: retained as a possible
        // partial frame, unparseable, and previously pasted in whole.
        queueMicrotask(() => socket.emit('data', Buffer.alloc(2_000, FRAME_START)))
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState(1).catch((error: unknown) => error)
    await advanceInSteps(1_500, 50)

    const error = await pending
    const message = error instanceof Error ? error.message : String(error)
    // This text is logged at warn level; a 4 KB buffer must not become a 12 KB line.
    expect(message).toContain('more bytes')
    expect(message.length).toBeLessThan(300)
  })

  it('rejects when the socket closes before a response arrives', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => socket.emit('close'))
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getPowerState()).rejects.toThrow(/closed before a response arrived/)
  })

  it('rejects when the socket write fails', async () => {
    class FailingWriteSocket extends FakeSocket {
      override write(_data: Buffer, callback?: (error?: Error | null) => void): boolean {
        callback?.(new Error('EPIPE'))
        return false
      }
    }

    const createConnection = jest.fn(() => {
      const socket = new FailingWriteSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getPowerState()).rejects.toThrow(/Failed to write to .*EPIPE/)
  })

  it('rejects a zone 1 source that reports Follow Zone 1', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => {
          // 0x00 means "follow zone 1", which zone 1 itself cannot be.
          socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x00, 0x0d]))
        })
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getSource(1)).rejects.toThrow(/unexpected for zone 1/)
  })

  it('rejects when zone 2 follows a zone 1 that also reports Follow Zone 1', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const write = socket.write.bind(socket)
      socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
        const ok = write(data, callback)
        const zone = data[1] ?? 0x02
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([0x21, zone, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x00, 0x0d]))
        })
        return ok
      }
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getSource(2)).rejects.toThrow(/Zone 1 source is Follow Zone 1/)
  })

  it('accepts a SourceDefinition object as well as an id', async () => {
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => {
        socket.emit('connect')
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([
            0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, 0x76, 0x0d,
          ]))
        })
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const cd = resolveSourceDefinition('cd')!
    await expect(client.setSource(cd, 1)).resolves.toBeUndefined()
  })

  it('rejects an unknown source name', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })

    await expect(client.setSource('NOPE', 1)).rejects.toBeInstanceOf(RangeError)
  })

  it('times out if connect never completes (and retry)', async () => {
    jest.useFakeTimers()
    const createConnection = jest.fn(() => new FakeSocket() as unknown as net.Socket)

    const client = new ConcertClient({
      host: '198.51.100.50',
      connectTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    // Attach the rejection handler before timers fire so Jest does not see an
    // unhandled rejection during advanceTimersByTimeAsync.
    const pending = expect(client.getPowerState()).rejects.toThrow(/Timed out connecting/)
    await jest.advanceTimersByTimeAsync(100) // first attempt
    await jest.advanceTimersByTimeAsync(STATE_QUERY_RETRY_MS)
    await jest.advanceTimersByTimeAsync(100) // retry attempt
    await pending
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  it('times out if a response never arrives after connect (and retry)', async () => {
    jest.useFakeTimers()
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = expect(client.getPowerState()).rejects.toThrow(
      // The message must name the receiver and zone: it is the failure an
      // operator sees most, and a bare "timed out" is not actionable.
      'Timed out waiting for a response from 198.51.100.50:50000 zone 1',
    )
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(100) // first attempt timeout
    await jest.advanceTimersByTimeAsync(STATE_QUERY_RETRY_MS) // retry delay
    await jest.advanceTimersByTimeAsync(100) // second attempt timeout
    await pending
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  it('retries a timed-out power query and succeeds', async () => {
    jest.useFakeTimers()
    let call = 0
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const index = call++
      queueMicrotask(() => {
        socket.emit('connect')
        if (index >= 1) {
          queueMicrotask(() => {
            socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
          })
        }
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(100) // first attempt timeout
    await jest.advanceTimersByTimeAsync(STATE_QUERY_RETRY_MS)
    await expect(pending).resolves.toBe(true)
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  describe('resend on the same connection', () => {
    const POWER_QUERY_FRAME = Buffer.from([0x21, 0x01, 0x00, 0x01, 0xf0, 0x0d])
    const POWER_ON_REPLY = Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d])

    /** One socket per dial; `answer(writeIndex)` decides which writes get a reply. */
    function connectionThatAnswers(answer: (writeIndex: number) => boolean): {
      createConnection: jest.Mock
      sockets: FakeSocket[]
    } {
      const sockets: FakeSocket[] = []
      const createConnection = jest.fn(() => {
        const socket = new FakeSocket()
        sockets.push(socket)
        const write = socket.write.bind(socket)
        socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
          const ok = write(data, callback)
          if (answer(socket.written.length - 1)) {
            queueMicrotask(() => socket.emit('data', POWER_ON_REPLY))
          }
          return ok
        }
        queueMicrotask(() => socket.emit('connect'))
        return socket as unknown as net.Socket
      })
      return { createConnection, sockets }
    }

    it('resends a dropped request on the same socket instead of redialing', async () => {
      jest.useFakeTimers()
      const { createConnection, sockets } = connectionThatAnswers((writeIndex) => writeIndex === 1)
      const client = new ConcertClient({
        host: '198.51.100.50',
        requestTimeoutMs: 5_000,
        requestResendMs: 1_000,
        createConnection: createConnection as unknown as typeof net.createConnection,
      })

      const pending = client.getPowerState()
      await advanceInSteps(1_100)

      await expect(pending).resolves.toBe(true)
      expect(createConnection).toHaveBeenCalledTimes(1)
      expect(sockets[0].written).toEqual([POWER_QUERY_FRAME, POWER_QUERY_FRAME])
      expect(sockets[0].destroyed).toBe(false)
    })

    it('stops resending once the reply arrives', async () => {
      jest.useFakeTimers()
      const { createConnection, sockets } = connectionThatAnswers(() => true)
      const client = new ConcertClient({
        host: '198.51.100.50',
        requestResendMs: 1_000,
        createConnection: createConnection as unknown as typeof net.createConnection,
      })

      const pending = client.getPowerState()
      await advanceInSteps(100)
      await expect(pending).resolves.toBe(true)
      await advanceInSteps(5_000, 250)

      expect(sockets[0].written).toHaveLength(1)
    })

    it('drops the socket only after resends go unanswered for the whole timeout', async () => {
      jest.useFakeTimers()
      const { createConnection, sockets } = connectionThatAnswers(() => false)
      const client = new ConcertClient({
        host: '198.51.100.50',
        requestTimeoutMs: 5_000,
        requestResendMs: 1_000,
        createConnection: createConnection as unknown as typeof net.createConnection,
      })

      const pending = expect(client.getPowerState()).rejects.toThrow(
        'Timed out waiting for a response from 198.51.100.50:50000 zone 1 (sent 5x)',
      )
      await advanceInSteps(4_900)
      expect(createConnection).toHaveBeenCalledTimes(1)
      expect(sockets[0].destroyed).toBe(false)

      await advanceInSteps(5_000 + STATE_QUERY_RETRY_MS + 500)
      await pending
      expect(sockets[0].written).toHaveLength(5)
      expect(sockets[0].destroyed).toBe(true)
      expect(createConnection).toHaveBeenCalledTimes(2)
    })

    it('resends a set whose ack was dropped', async () => {
      jest.useFakeTimers()
      const sockets: FakeSocket[] = []
      const createConnection = jest.fn(() => {
        const socket = new FakeSocket()
        sockets.push(socket)
        const write = socket.write.bind(socket)
        socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
          const ok = write(data, callback)
          if (socket.written.length === 2) {
            queueMicrotask(() => socket.emit('data', Buffer.from([
              0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_ON, 0x0d,
            ])))
          }
          return ok
        }
        queueMicrotask(() => socket.emit('connect'))
        return socket as unknown as net.Socket
      })
      const client = new ConcertClient({
        host: '198.51.100.50',
        requestResendMs: 1_000,
        createConnection: createConnection as unknown as typeof net.createConnection,
      })

      const pending = client.setPower(true, 1, { timeoutMs: 2_500 })
      await advanceInSteps(1_100)

      await expect(pending).resolves.toBeUndefined()
      expect(createConnection).toHaveBeenCalledTimes(1)
      expect(sockets[0].written).toEqual([buildPowerOn(1), buildPowerOn(1)])
    })
  })

  it('rejects oversized response buffers', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.alloc(MAX_RESPONSE_BUFFER_BYTES + 1, 0x21))
    await expect(pending).rejects.toBeInstanceOf(ProtocolError)
  })

  it('writes the expected RC5 power-on frame', () => {
    expect([...buildPowerOn(1)]).toEqual([
      0x21, 0x01, COMMAND_RC5, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_ON, 0x0d,
    ])
  })

  it('queries and sets source via 0x1D / RC5', async () => {
    const { createConnection, written } = createScriptedConnection([
      Buffer.from([0x21, 0x01, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x01, 0x0d]),
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, 0x76, 0x0d]),
    ])

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getSource()).resolves.toBe('cd')
    await expect(client.setSource('CD')).resolves.toBeUndefined()
    expect([...written[0]]).toEqual([0x21, 0x01, COMMAND_SOURCE, 0x01, 0xf0, 0x0d])
    expect([...written[1]]).toEqual([0x21, 0x01, COMMAND_RC5, 0x02, RC5_SYSTEM_ZONE1, 0x76, 0x0d])
  })

  it('resolves Zone 2 Follow Zone 1 by querying Zone 1 source', async () => {
    const { createConnection, written } = createScriptedConnection([
      // Zone 2: Follow Zone 1
      Buffer.from([0x21, 0x02, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x00, 0x0d]),
      // Zone 1: CD
      Buffer.from([0x21, 0x01, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x01, 0x0d]),
    ])

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getSource(2)).resolves.toBe('cd')
    expect([...written[0]]).toEqual([0x21, 0x02, COMMAND_SOURCE, 0x01, 0xf0, 0x0d])
    expect([...written[1]]).toEqual([0x21, 0x01, COMMAND_SOURCE, 0x01, 0xf0, 0x0d])
  })

  it('succeeds when power-set times out but a later query confirms standby', async () => {
    jest.useFakeTimers()
    let call = 0
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const index = call++
      queueMicrotask(() => {
        socket.emit('connect')
        if (index >= 1) {
          queueMicrotask(() => {
            // Power query: zone in standby
            socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, 0x00, 0x0d]))
          })
        }
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.setPower(false)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(100) // set timeout
    await jest.advanceTimersByTimeAsync(1_500) // settle before verify query
    await expect(pending).resolves.toBeUndefined()
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  it('rethrows when power-set times out and verify query disagrees', async () => {
    jest.useFakeTimers()
    let call = 0
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const index = call++
      queueMicrotask(() => {
        socket.emit('connect')
        if (index >= 1) {
          queueMicrotask(() => {
            // Still on — command did not take effect
            socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
          })
        }
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    // Attach the rejection handler before advancing so Jest does not observe a
    // momentarily unhandled rejection.
    const pending = expect(client.setPower(false)).rejects.toBeInstanceOf(ConnectionError)
    await advanceInSteps(100 + SET_SETTLE_MS * SET_VERIFY_ATTEMPTS)
    await pending
    // One set attempt, then one query per verification attempt.
    expect(createConnection).toHaveBeenCalledTimes(1 + SET_VERIFY_ATTEMPTS)
  })

  it('queries and sets volume on one connection', async () => {
    const { createConnection, written } = createScriptedConnection([
      Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_OK, 0x01, 57, 0x0d]),
      Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_OK, 0x01, 57, 0x0d]),
    ])

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    await expect(client.getVolume(1)).resolves.toBe(57)
    await expect(client.setVolume(57, 1)).resolves.toBeUndefined()
    expect([...written[0]]).toEqual([0x21, 0x01, COMMAND_VOLUME, 0x01, 0xf0, 0x0d])
    expect([...written[1]]).toEqual([0x21, 0x01, COMMAND_VOLUME, 0x01, 57, 0x0d])
  })

  it('single-flights concurrent getVolume calls for the same zone', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const first = client.getVolume(1)
    const second = client.getVolume(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)
    socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_OK, 0x01, 40, 0x0d]))
    await expect(Promise.all([first, second])).resolves.toEqual([40, 40])
  })

  it('succeeds when volume-set times out but a later query confirms the level', async () => {
    jest.useFakeTimers()
    let call = 0
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const index = call++
      queueMicrotask(() => {
        socket.emit('connect')
        if (index >= 1) {
          queueMicrotask(() => {
            socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_OK, 0x01, 57, 0x0d]))
          })
        }
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.setVolume(57, 1)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(100)
    await jest.advanceTimersByTimeAsync(1_500)
    await expect(pending).resolves.toBeUndefined()
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  it('setVolumeWhenReady retries after invalid-state then succeeds', async () => {
    jest.useFakeTimers()
    const logger = { info: jest.fn(), debug: jest.fn() }
    const client = new ConcertClient({
      host: '198.51.100.50',
      logger,
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setVolume = jest.spyOn(client, 'setVolume')
      .mockRejectedValueOnce(new ProtocolError('volume set rejected: invalid command in current state', {
        answerCode: ANSWER_INVALID_STATE,
      }))
      .mockResolvedValueOnce(undefined)

    const pending = client.setVolumeWhenReady(57, 1)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(WAKE_RETRY_INTERVAL_MS)
    await expect(pending).resolves.toBeUndefined()
    expect(setVolume).toHaveBeenCalledTimes(2)
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('receiver ready'))
  })

  it('setVolumeWhenReady does not retry permanent protocol errors', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setVolume = jest.spyOn(client, 'setVolume').mockRejectedValue(
      new ProtocolError('volume set rejected: incorrect parameter', { answerCode: 0x84 }),
    )

    await expect(client.setVolumeWhenReady(57, 1)).rejects.toBeInstanceOf(ProtocolError)
    expect(setVolume).toHaveBeenCalledTimes(1)
  })

  it('setVolumeWhenReady gives up after the ready timeout', async () => {
    jest.useFakeTimers()
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setVolume = jest.spyOn(client, 'setVolume').mockRejectedValue(
      new ProtocolError('volume set rejected: invalid command in current state', {
        answerCode: ANSWER_INVALID_STATE,
      }),
    )

    const pending = client.setVolumeWhenReady(57, 1)
    const expectation = expect(pending).rejects.toBeInstanceOf(ProtocolError)
    await jest.advanceTimersByTimeAsync(WAKE_RETRY_TIMEOUT_MS + WAKE_RETRY_INTERVAL_MS)
    await expectation
    // The loop must actually fill the window rather than giving up after a
    // couple of tries; allow slack for the attempt that straddles the deadline.
    const expectedAttempts = WAKE_RETRY_TIMEOUT_MS / WAKE_RETRY_INTERVAL_MS
    expect(setVolume.mock.calls.length).toBeGreaterThanOrEqual(expectedAttempts - 1)
  })

  it('setSourceWhenReady retries after invalid-state then succeeds', async () => {
    jest.useFakeTimers()
    const logger = { info: jest.fn(), debug: jest.fn() }
    const client = new ConcertClient({
      host: '198.51.100.50',
      logger,
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setSource = jest.spyOn(client, 'setSource')
      .mockRejectedValueOnce(new ProtocolError('source set rejected: invalid command in current state', {
        answerCode: ANSWER_INVALID_STATE,
      }))
      .mockResolvedValueOnce(undefined)

    const pending = client.setSourceWhenReady('CD', 1)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(WAKE_RETRY_INTERVAL_MS)
    await expect(pending).resolves.toBeUndefined()
    expect(setSource).toHaveBeenCalledTimes(2)
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('receiver ready'))
  })

  it('setSourceWhenReady does not retry permanent protocol errors', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setSource = jest.spyOn(client, 'setSource').mockRejectedValue(
      new ProtocolError('source set rejected: incorrect parameter', { answerCode: 0x84 }),
    )

    await expect(client.setSourceWhenReady('CD', 1)).rejects.toBeInstanceOf(ProtocolError)
    expect(setSource).toHaveBeenCalledTimes(1)
  })

  it('setSourceWhenReady gives up after the ready timeout', async () => {
    jest.useFakeTimers()
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    const setSource = jest.spyOn(client, 'setSource').mockRejectedValue(
      new ProtocolError('source set rejected: invalid command in current state', {
        answerCode: ANSWER_INVALID_STATE,
      }),
    )

    const pending = client.setSourceWhenReady('CD', 1)
    const expectation = expect(pending).rejects.toBeInstanceOf(ProtocolError)
    await jest.advanceTimersByTimeAsync(WAKE_RETRY_TIMEOUT_MS + WAKE_RETRY_INTERVAL_MS)
    await expectation
    const expectedAttempts = WAKE_RETRY_TIMEOUT_MS / WAKE_RETRY_INTERVAL_MS
    expect(setSource.mock.calls.length).toBeGreaterThanOrEqual(expectedAttempts - 1)
  })

  it('succeeds when source-set times out but a later query confirms the input', async () => {
    jest.useFakeTimers()
    let call = 0
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      const index = call++
      queueMicrotask(() => {
        socket.emit('connect')
        if (index >= 1) {
          queueMicrotask(() => {
            socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x01, 0x0d]))
          })
        }
      })
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.setSource('CD', 1)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(100)
    await jest.advanceTimersByTimeAsync(1_500)
    await expect(pending).resolves.toBeUndefined()
    expect(createConnection).toHaveBeenCalledTimes(2)
  })

  it('single-flights concurrent getSource calls for the same zone', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const first = client.getSource(1)
    const second = client.getSource(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)
    socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_SOURCE, ANSWER_OK, 0x01, 0x01, 0x0d]))
    await expect(Promise.all([first, second])).resolves.toEqual(['cd', 'cd'])
  })

  it('rejects unknown sources on setSource', async () => {
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: jest.fn() as unknown as typeof net.createConnection,
    })
    await expect(client.setSource('tape')).rejects.toThrow(/Unknown source/)
  })

  it('serializes concurrent power and volume queries onto one socket', async () => {
    const sockets: FakeSocket[] = []
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      sockets.push(socket)
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const power = client.getPowerState()
    const volume = client.getVolume(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)

    sockets[0].emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))
    await expect(power).resolves.toBe(true)

    await new Promise((resolve) => setImmediate(resolve))
    expect(createConnection).toHaveBeenCalledTimes(1)
    sockets[0].emit('data', Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_OK, 0x01, 57, 0x0d]))
    await expect(volume).resolves.toBe(57)
    expect(sockets[0].destroyed).toBe(false)
  })

  it('remembers last power state after successful query and set', async () => {
    const { createConnection } = createScriptedConnection([
      Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]),
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_OFF, 0x0d]),
    ])

    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    expect(client.getLastPowerState(1)).toBeUndefined()
    await expect(client.getPowerState(1)).resolves.toBe(true)
    expect(client.getLastPowerState(1)).toBe(true)
    await expect(client.setPower(false, 1)).resolves.toBeUndefined()
    expect(client.getLastPowerState(1)).toBe(false)
  })

  it('reports a status frame as a reply', async () => {
    const events: string[] = []
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
      onExchange: (result) => {
        events.push(result)
      },
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_OK, 0x01, POWER_ON, 0x0d]))

    await expect(pending).resolves.toBe(true)
    expect(events).toEqual(['reply'])
  })

  it('reports a rejected command as a reply', async () => {
    const events: string[] = []
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
      onExchange: (result) => {
        events.push(result)
      },
    })

    const pending = client.getPowerState()
    await new Promise((resolve) => setImmediate(resolve))
    socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_INVALID_STATE, 0x00, 0x0d]))

    await expect(pending).rejects.toBeInstanceOf(ProtocolError)
    expect(events).toEqual(['reply'])
  })

  it('does not report a paused poll as a new unreachable attempt', async () => {
    const events: string[] = []
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED')))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host: '198.51.100.50',
      createConnection: createConnection as unknown as typeof net.createConnection,
      onExchange: (result) => {
        events.push(result)
      },
    })

    for (let attempt = 0; attempt < QUERY_BREAKER_FAILURE_THRESHOLD; attempt++) {
      await expect(client.getPowerState()).rejects.toBeInstanceOf(ConnectionError)
    }
    const noted = events.length
    expect(events.every((event) => event === 'unreachable')).toBe(true)

    await expect(client.getPowerState()).rejects.toThrow(/pausing polls/)
    expect(events).toHaveLength(noted)
  })
})

describe('ConcertClient write intents', () => {
  const host = '192.0.2.10'

  afterEach(() => {
    jest.useRealTimers()
  })

  it('does not send a write that a newer one replaced', async () => {
    const { createConnection, written } = createScriptedConnection([])
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const stale = client.beginWrite('power', 1)
    client.beginWrite('power', 1)

    await expect(client.setPower(true, 1, { intent: stale })).rejects.toBeInstanceOf(SupersededError)
    expect(createConnection).not.toHaveBeenCalled()
    expect(written).toHaveLength(0)
  })

  it('keeps writes of other kinds and zones current', () => {
    const client = new ConcertClient({ host })
    const power = client.beginWrite('power', 1)
    const volume = client.beginWrite('volume', 1)
    const zone2 = client.beginWrite('power', 2)
    client.beginWrite('power', 1)

    expect(power.isCurrent()).toBe(false)
    expect(volume.isCurrent()).toBe(true)
    expect(zone2.isCurrent()).toBe(true)
  })

  it('lets standby make pending volume and source writes stale', () => {
    const client = new ConcertClient({ host })
    const volume = client.beginWrite('volume', 1)
    const source = client.beginWrite('source', 1)
    const power = client.beginWrite('power', 1)
    const otherZone = client.beginWrite('volume', 2)
    client.supersedeWrites(['volume', 'source'], 1)

    expect(volume.isCurrent()).toBe(false)
    expect(source.isCurrent()).toBe(false)
    expect(power.isCurrent()).toBe(true)
    expect(otherZone.isCurrent()).toBe(true)
  })

  it('rejects an intent for a different kind or zone', async () => {
    const client = new ConcertClient({ host })
    await expect(client.setVolume(40, 1, { intent: client.beginWrite('volume', 2) }))
      .rejects.toBeInstanceOf(RangeError)
    await expect(client.setVolume(40, 1, { intent: client.beginWrite('source', 1) }))
      .rejects.toBeInstanceOf(RangeError)
  })

  it('stops resending a write once a newer one starts, and drops the socket', async () => {
    jest.useFakeTimers()
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const outcome = client.setPower(true, 1, { intent: client.beginWrite('power', 1) })
      .catch((error: unknown) => error)
    await advanceInSteps(100)
    expect(socket.written).toHaveLength(1)

    client.beginWrite('power', 1)
    await advanceInSteps(DEFAULT_REQUEST_RESEND_MS)

    expect(await outcome).toBeInstanceOf(SupersededError)
    // Not sent again, and the socket is gone, so a late ack for this Power On
    // cannot be read as the newer write's answer.
    expect(socket.written).toHaveLength(1)
    expect(socket.destroyed).toBe(true)
    client.close()
  })

  it('stops a wake retry loop when a newer write replaces it', async () => {
    jest.useFakeTimers()
    const notReady = Buffer.from([0x21, 0x01, COMMAND_VOLUME, ANSWER_INVALID_STATE, 0x00, 0x0d])
    const { createConnection, written } = createScriptedConnection(Array.from({ length: 10 }, () => notReady))
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const outcome = client.setVolumeWhenReady(40, 1, { intent: client.beginWrite('volume', 1) })
      .catch((error: unknown) => error)
    await advanceInSteps(100)
    const sent = written.length
    expect(sent).toBe(1)

    client.beginWrite('volume', 1)
    await advanceInSteps(WAKE_RETRY_INTERVAL_MS + 100)

    expect(await outcome).toBeInstanceOf(SupersededError)
    expect(written).toHaveLength(sent)
    client.close()
  })

  it('stops a missing-ack check when a newer write replaces it', async () => {
    jest.useFakeTimers()
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host,
      requestTimeoutMs: 100,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const intent = client.beginWrite('volume', 1)
    const outcome = client.setVolume(40, 1, { intent }).catch((error: unknown) => error)
    // The set times out, so the client starts reading the level back. A newer
    // write lands before that check: the old set stops instead of reporting.
    await advanceInSteps(100)
    client.beginWrite('volume', 1)
    await advanceInSteps(SET_SETTLE_MS * SET_VERIFY_ATTEMPTS + 500)

    expect(await outcome).toBeInstanceOf(SupersededError)
    client.close()
  })
})

describe('ConcertClient acknowledgement matching', () => {
  const host = '192.0.2.10'

  it('does not take an RC5 ack for another command as this one', async () => {
    const socket = new FakeSocket()
    const createConnection = jest.fn(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    let settled = false
    const pending = client.setSource('CD', 1).finally(() => {
      settled = true
    })
    await new Promise((resolve) => setImmediate(resolve))

    // A second reply to an earlier, resent Power On arrives first.
    socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, RC5_POWER_ON, 0x0d]))
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    socket.emit('data', Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x02, RC5_SYSTEM_ZONE1, 0x76, 0x0d]))
    await expect(pending).resolves.toBeUndefined()
    client.close()
  })

  it('accepts an RC5 ack that carries no data', async () => {
    const { createConnection } = createScriptedConnection([
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_OK, 0x00, 0x0d]),
    ])
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    await expect(client.setSource('CD', 1)).resolves.toBeUndefined()
    client.close()
  })
})

describe('ConcertClient reachability', () => {
  const host = '192.0.2.10'

  afterEach(() => {
    jest.useRealTimers()
  })

  it('treats a rejected query as proof the receiver is reachable', async () => {
    jest.useFakeTimers()
    let mode: 'refuse' | 'reject' = 'refuse'
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      if (mode === 'refuse') {
        queueMicrotask(() => socket.emit(
          'error',
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        ))
        return socket as unknown as net.Socket
      }
      const write = socket.write.bind(socket)
      socket.write = (data: Buffer, callback?: (error?: Error | null) => void): boolean => {
        const ok = write(data, callback)
        queueMicrotask(() => {
          socket.emit('data', Buffer.from([0x21, 0x01, 0x00, ANSWER_INVALID_STATE, 0x00, 0x0d]))
          // Close after answering, so the next query dials and meets the refusal.
          socket.emit('end')
        })
        return ok
      }
      queueMicrotask(() => socket.emit('connect'))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const query = async (): Promise<unknown> => {
      const outcome = client.getPowerState(1).then(() => 'ok', (error: unknown) => error)
      await advanceInSteps(STATE_QUERY_RETRY_MS + 200)
      return outcome
    }

    for (let i = 0; i < QUERY_BREAKER_FAILURE_THRESHOLD - 1; i++) {
      expect(await query()).toBeInstanceOf(ConnectionError)
    }
    mode = 'reject'
    expect(await query()).toBeInstanceOf(ProtocolError)
    mode = 'refuse'
    // Without the reset, the next failure would be the third in a row and
    // open the breaker, so the one after it would be paused.
    for (let i = 0; i < QUERY_BREAKER_FAILURE_THRESHOLD - 1; i++) {
      const error = await query()
      expect(error).toBeInstanceOf(ConnectionError)
      expect((error as ConnectionError).paused).toBe(false)
    }
    client.close()
  })

  it('does not report a request that ran out of budget before dialing', async () => {
    const events: string[] = []
    const { createConnection } = createScriptedConnection([])
    const client = new ConcertClient({
      host,
      createConnection: createConnection as unknown as typeof net.createConnection,
      onExchange: (result) => {
        events.push(result)
      },
    })

    await expect(client.setVolume(40, 1, { timeoutMs: 0 })).rejects.toBeInstanceOf(ConnectionError)
    expect(createConnection).not.toHaveBeenCalled()
    // Nothing was dialed, so nothing about reachability is known.
    expect(events).toEqual([])
  })

  it('reports a shutdown as ClientClosedError, which is not worth waiting out', async () => {
    const client = new ConcertClient({ host })
    client.close()
    const error = await client.setVolumeWhenReady(40, 1).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ClientClosedError)
    expect(error).toBeInstanceOf(ConnectionError)
    expect(isReceiverNotReadyError(error)).toBe(false)
  })
})

describe('ConcertClient on a receiver that may be gone', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('tells a silent receiver from one that never accepts a connection', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isSilent = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })

    const silent = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    expect(isReceiverWaking(await silent)).toBe(true)

    receiver.isReachable = false
    const absent = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    // A background retry may still try such a host, but no write may count on it.
    expect(isReceiverNotReadyError(await absent)).toBe(true)
    expect(isReceiverWaking(await absent)).toBe(false)
    client.close()
  })

  it('says that the receiver is gone when an open connection goes silent and no new one is accepted', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isReachable = false

    // Two writes at once: the second one is dialing while the first one wants
    // to check, so the first one never gets to dial for itself.
    const errors = Promise.all([
      client.setPower(false, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
      client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
    ])
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    const [power, volume] = await errors
    expect(power).toMatchObject({
      message: '192.0.2.10:50000 stopped answering and did not accept a new connection',
    })
    expect(isReceiverWaking(power)).toBe(false)
    expect(isReceiverWaking(volume)).toBe(false)
    client.close()
  })

  it('keeps every write of a scene alive while a connected receiver stays silent', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isSilent = true

    const errors = Promise.all([
      client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
      client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
    ])
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    for (const error of await errors) {
      expect(isReceiverWaking(error)).toBe(true)
    }
    client.close()
  })

  it('reports why a connection failed, not that the time ran out while checking', async () => {
    jest.useFakeTimers({ now: 0 })
    const createConnection = jest.fn(() => {
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', new Error('connect ECONNREFUSED')))
      return socket as unknown as net.Socket
    })
    const client = new ConcertClient({
      host: '192.0.2.10',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })

    const pending = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(3_000)
    expect(await pending).toMatchObject({ message: expect.stringContaining('ECONNREFUSED') })
    client.close()
  })

  it('reports a shutdown during the check after a missing ack as ClientClosedError', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isSilent = true

    const pending = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(2_000)
    client.close()
    expect(await pending).toBeInstanceOf(ClientClosedError)
  })

  it('takes a rejection in the current state as a receiver that may be waking', () => {
    expect(isReceiverWaking(new ProtocolError('refused', { answerCode: ANSWER_INVALID_STATE }))).toBe(true)
    expect(isReceiverWaking(new ProtocolError('refused', { answerCode: 0x84 }))).toBe(false)
  })

  it('gives a short budget to the open connection instead of dropping it early', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const createConnection = jest.fn(receiver.createConnection)
    const client = new ConcertClient({
      host: '192.0.2.10',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    await client.getPowerState(1)
    receiver.isSilent = true

    const pending = client.setPower(true, 1, { timeoutMs: 2 * RECONNECT_RESERVE_MS - 1 })
      .catch((error: unknown) => error)
    await advanceInSteps(RECONNECT_RESERVE_MS + 500)
    expect(createConnection).toHaveBeenCalledTimes(1)
    await advanceInSteps(1_000)
    await pending
    client.close()
  })

  it('does not call a zone standby while a power-on may still be waking it', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    expect(await client.isInStandby(1)).toBe(true)

    await client.setPower(true, 1)
    // It took the command, and the zone does not say so yet.
    receiver.isOn = false
    expect(await client.getPowerState(1)).toBe(false)
    expect(await client.isInStandby(1)).toBe(false)
    // Zone 2 has its own power, and nothing is waking it.
    expect(await client.isInStandby(2)).toBe(true)

    await jest.advanceTimersByTimeAsync(WAKE_RETRY_TIMEOUT_MS)
    expect(await client.isInStandby(1)).toBe(true)
    client.close()
  })

  it('stops waiting for a power-on once the zone was seen on and then in standby', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.setPower(true, 1)
    expect(await client.getPowerState(1)).toBe(true)

    // Turned off with the remote, well within the wake window.
    receiver.isOn = false
    expect(await client.isInStandby(1)).toBe(true)
    client.close()
  })

  it('repeats a query however often it made room for a write', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    receiver.isSilent = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })

    // This also confirms a power command, and then a failure takes the switch back.
    const query = client.getPowerState(1).catch((error: unknown) => error)
    for (let tap = 0; tap <= 1 + STATE_QUERY_RETRIES; tap++) {
      const write = client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      expect(isReceiverWaking(await write)).toBe(true)
    }
    receiver.isSilent = false
    await advanceInSteps(DEFAULT_REQUEST_RESEND_MS)
    expect(await query).toBe(true)
    client.close()
  })

  it('waits for a connection whose first packet was lost', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    // The open connection leads nowhere, and the system sends a lost first
    // packet of the new one again after a second.
    receiver.reboot()
    receiver.acceptMs = 1_050

    const errors = Promise.all([
      client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
      client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
    ])
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    expect(await errors).toEqual([undefined, undefined])
    expect(receiver.appliedVolumes).toEqual([30])
    client.close()
  })

  it('keeps a write alive when the other write of its scene has just dropped the new connection', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isSilent = true
    receiver.acceptMs = 5

    // The volume gives up first, and takes the connection it dialed with it.
    // The power write has one millisecond left, too short to dial another.
    const errors = Promise.all([
      client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
      client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS - 1 }).catch((error: unknown) => error),
    ])
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS + 50)
    for (const error of await errors) {
      expect(isReceiverWaking(error)).toBe(true)
    }
    client.close()
  })

  it.each([10, 900])('keeps a write alive that has only %i ms left to connect after another one gave up', async (leftMs) => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isSilent = true
    // The first packet of the next connection is lost.
    receiver.acceptMs = 1_050

    const power = client.setPower(true, 1, { timeoutMs: 60_000, intent: client.beginWrite('power', 1) })
      .catch((error: unknown) => error)
    await advanceInSteps(DEFAULT_REQUEST_TIMEOUT_MS - HOMEKIT_WRITE_BUDGET_MS + leftMs, 10)
    const volume = client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS, intent: client.beginWrite('volume', 1) })
      .catch((error: unknown) => error)
    // The dial runs on past the budget, until it has decided.
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS + RECONNECT_RESERVE_MS, 10)
    expect(isReceiverWaking(await volume)).toBe(true)
    client.close()
    await power
  })

  it('calls the receiver gone after a dial that nothing accepted, also when a write cut it short', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isReachable = false

    const polls = [client.getPowerState(1), client.getVolume(1)].map((poll) => poll.catch(() => undefined))
    const power = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS, intent: client.beginWrite('power', 1) })
      .catch((error: unknown) => error)
    await advanceInSteps(700)
    // Interrupts the second poll while it dials, and leaves the power write too
    // little time for a dial of its own.
    const volume = client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS, intent: client.beginWrite('volume', 1) })
      .catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    expect(isReceiverWaking(await power)).toBe(false)
    expect(isReceiverWaking(await volume)).toBe(false)
    client.close()
    await Promise.all(polls)
  })

  it('retries a command that was never sent when the receiver answers right after', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    let dials = 0
    const createConnection = (() => {
      dials += 1
      if (dials > 1) {
        return receiver.createConnection({ port: 50_000 })
      }
      const socket = new FakeSocket()
      queueMicrotask(() => socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })))
      return socket as unknown as net.Socket
    }) as unknown as typeof net.createConnection
    const client = new ConcertClient({ host: '192.0.2.10', createConnection })

    const pending = client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    expect(isReceiverWaking(await pending)).toBe(true)
    client.close()
  })

  it('calls the receiver gone when Homebridge was held up just before it dialed again', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    receiver.isReachable = false

    const errors = Promise.all([
      client.setPower(false, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
      client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error),
    ])
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS - RECONNECT_RESERVE_MS - 100)
    // The clock moves on and no timer runs, so the budget leaves the new dial
    // less than it needs to decide.
    jest.setSystemTime(Date.now() + 400)
    await advanceInSteps(2 * RECONNECT_RESERVE_MS)
    for (const error of await errors) {
      expect(isReceiverWaking(error)).toBe(false)
    }
    client.close()
  })

  it('calls the receiver gone soon after a power-on, once the zone was seen on', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.setPower(true, 1)
    expect(await client.getPowerState(1)).toBe(true)
    receiver.isReachable = false

    const pending = client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    expect(isReceiverWaking(await pending)).toBe(false)
    client.close()
  })

  it('still counts the zone as booting after a second power-on that failed', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.setPower(true, 1)
    // It took the power-on, and accepts nothing for a while as it boots.
    receiver.isReachable = false

    for (const write of [
      () => client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }),
      () => client.setVolume(30, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }),
    ]) {
      const pending = write().catch((error: unknown) => error)
      await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
      expect(isReceiverWaking(await pending)).toBe(true)
    }
    client.close()
  })
})

describe('ConcertClient on a power command that is refused', () => {
  /** A connected client whose receiver refuses power commands from now on. */
  async function refusing(isOn: boolean): Promise<ConcertClient> {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = isOn
    receiver.refusesPower = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    await client.getPowerState(1)
    return client
  }

  afterEach(() => {
    jest.useRealTimers()
  })

  it('takes a second power-on as done when the zone is already on', async () => {
    const client = await refusing(true)
    await expect(client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS })).resolves.toBeUndefined()
    client.close()
  })

  it('passes the refusal on when the zone is not as asked', async () => {
    const client = await refusing(false)
    await expect(client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS })).rejects.toBeInstanceOf(ProtocolError)
    client.close()
  })

  it('leaves it to be confirmed when the power query is refused as well', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isRefusing = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    const error = await client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS })
      .catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ConnectionError)
    expect(isReceiverWaking(error)).toBe(true)
    client.close()
  })

  it('sends the command again until the booting zone takes it', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isOn = true
    receiver.isRefusing = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    let isDone = false
    const confirm = client.setPower(false, 1, { timeoutMs: POWER_CONFIRM_TIMEOUT_MS }).then(() => {
      isDone = true
    })
    await advanceInSteps(15_000)
    expect(isDone).toBe(false)

    receiver.isRefusing = false
    await advanceInSteps(WAKE_RETRY_INTERVAL_MS)
    await confirm
    expect(receiver.isOn).toBe(false)
    client.close()
  })

  it('gives up on a zone that refuses for the whole wake window', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isRefusing = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    const confirm = client.setPower(true, 1, { timeoutMs: POWER_CONFIRM_TIMEOUT_MS }).catch((error: unknown) => error)
    await advanceInSteps(POWER_CONFIRM_TIMEOUT_MS)
    expect(await confirm).toBeInstanceOf(ConnectionError)
    client.close()
  })

  it('does not send the command again once a newer tap has replaced it', async () => {
    jest.useFakeTimers({ now: 0 })
    const receiver = new FakeReceiver()
    receiver.isRefusing = true
    const client = new ConcertClient({ host: '192.0.2.10', createConnection: receiver.createConnection })
    const confirm = client.setPower(true, 1, {
      timeoutMs: POWER_CONFIRM_TIMEOUT_MS,
      intent: client.beginWrite('power', 1),
    }).catch((error: unknown) => error)
    await advanceInSteps(WAKE_RETRY_INTERVAL_MS / 2)
    client.beginWrite('power', 1)
    receiver.isRefusing = false
    await advanceInSteps(WAKE_RETRY_INTERVAL_MS)
    expect(await confirm).toBeInstanceOf(SupersededError)
    expect(receiver.isOn).toBe(false)
    client.close()
  })

  it('leaves it to be confirmed when the power query gets no answer', async () => {
    jest.useFakeTimers({ now: 0 })
    // Answers the command, and nothing after it.
    const { createConnection } = createScriptedConnection([
      Buffer.from([0x21, 0x01, COMMAND_RC5, ANSWER_INVALID_STATE, 0x00, 0x0d]),
    ])
    const client = new ConcertClient({
      host: '192.0.2.10',
      createConnection: createConnection as unknown as typeof net.createConnection,
    })
    const pending = client.setPower(true, 1, { timeoutMs: HOMEKIT_WRITE_BUDGET_MS }).catch((error: unknown) => error)
    await advanceInSteps(HOMEKIT_WRITE_BUDGET_MS)
    const error = await pending
    expect(error).toBeInstanceOf(ConnectionError)
    expect(isReceiverWaking(error)).toBe(true)
    client.close()
  })
})

describe('ConcertClient on a change made at the receiver', () => {
  const PVR = 0x05

  /** A client that has read the input once, and how often it reported a change. */
  async function connected(): Promise<{ client: ConcertClient, receiver: FakeReceiver, onAnnounced: jest.Mock }> {
    const receiver = new FakeReceiver()
    receiver.isOn = true
    const onAnnounced = jest.fn()
    const client = new ConcertClient({
      host: '192.0.2.10',
      createConnection: receiver.createConnection,
      onAnnounced,
    })
    await client.getSource(1)
    return { client, receiver, onAnnounced }
  }

  it('reports it when the receiver announces another input', async () => {
    const { client, receiver, onAnnounced } = await connected()
    expect(onAnnounced).not.toHaveBeenCalled()

    receiver.announce(COMMAND_SOURCE, PVR)
    expect(onAnnounced).toHaveBeenCalledTimes(1)
    client.close()
  })

  it('stays quiet about a frame that repeats what was already read, such as a second answer', async () => {
    const { client, receiver, onAnnounced } = await connected()
    receiver.announce(COMMAND_SOURCE, receiver.source)
    receiver.announce(COMMAND_SOURCE, PVR)
    receiver.announce(COMMAND_SOURCE, PVR)
    expect(onAnnounced).toHaveBeenCalledTimes(1)
    client.close()
  })

  it('may be read at once although the re-reads were paused, because the receiver is there', async () => {
    jest.useFakeTimers({ now: 0 })
    const { client, receiver } = await connected()
    receiver.isSilent = true
    const failures = Array.from({ length: QUERY_BREAKER_FAILURE_THRESHOLD }, () => (
      client.getPowerState(1, 'post-set').catch((error: unknown) => error)
    ))
    await advanceInSteps(2 * QUERY_BREAKER_FAILURE_THRESHOLD * (DEFAULT_REQUEST_TIMEOUT_MS + STATE_QUERY_RETRY_MS))
    await Promise.all(failures)
    await expect(client.getPowerState(1, 'post-set')).rejects.toMatchObject({ paused: true })

    // A command that is still unanswered has a connection open.
    const power = client.setPower(true, 1)
    await advanceInSteps(100)
    receiver.announce(COMMAND_SOURCE, PVR)
    const read = client.getPowerState(1, 'post-set').catch((error: unknown) => error)
    receiver.isSilent = false
    await advanceInSteps(DEFAULT_REQUEST_RESEND_MS)
    await power
    expect(await read).toBe(true)
    client.close()
    jest.useRealTimers()
  })

  it('stays quiet about a rejection and about a remote-key echo, which carry no state', async () => {
    const { client, receiver, onAnnounced } = await connected()
    receiver.announce(COMMAND_SOURCE, PVR, ANSWER_INVALID_STATE)
    receiver.announce(COMMAND_RC5, 0x10)
    expect(onAnnounced).not.toHaveBeenCalled()
    client.close()
  })

  it('reports one that arrives while another answer is awaited, and still takes that answer', async () => {
    const { client, receiver, onAnnounced } = await connected()
    const volume = client.getVolume(1)
    receiver.announce(COMMAND_SOURCE, PVR)
    await expect(volume).resolves.toBe(receiver.volume)
    expect(onAnnounced).toHaveBeenCalledTimes(1)
    client.close()
  })
})
