/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * A receiver behind a fake socket, for tests that run a real ConcertClient.
 */

import { EventEmitter } from 'node:events'
import type net from 'node:net'

import {
  ANSWER_INVALID_STATE,
  ANSWER_OK,
  COMMAND_POWER,
  COMMAND_RC5,
  COMMAND_SOURCE,
  COMMAND_VOLUME,
  RC5_POWER_OFF,
  RC5_POWER_ON,
  SOURCE_QUERY,
  VOLUME_QUERY,
} from '../../src/api/protocol'

/**
 * Run `event` after the current call, as a socket does. Not `queueMicrotask`,
 * which fake timers hold back until the test advances them.
 */
function deliver(event: () => void): void {
  void Promise.resolve().then(event)
}

/** The settings and faults a test can change while the client is connected. */
export class FakeReceiver {
  isOn = false
  volume = 10
  /** The input's code on the wire. */
  source = 0x01
  /** False once it has lost power: dials never complete and open sockets go silent. */
  isReachable = true
  /** True while it takes connections but answers nothing. */
  isSilent = false
  /** False for a receiver that applies a power command without echoing it. */
  echoesPower = true
  /** True while it refuses everything, also the power query. */
  isRefusing = false
  /** True for a receiver that goes silent once it has refused a volume. */
  stallsAfterRefusal = false
  /** True while it refuses power commands, as a booting zone may. */
  refusesPower = false
  /** How long it takes to accept a connection. Needs fake timers when not zero. */
  acceptMs = 0
  /** Epoch ms from which a powered zone accepts volume commands. */
  readyAt = 0
  /** Volume levels that reached the receiver and were applied, in order. */
  readonly appliedVolumes: number[] = []
  private socket?: EventEmitter
  /** Counts restarts. A connection from before the last one leads nowhere. */
  private boots = 0

  readonly createConnection = (() => {
    const boot = this.boots
    const socket = Object.assign(new EventEmitter(), {
      write: (data: Buffer, callback?: (error?: Error | null) => void) => {
        callback?.(null)
        const isAlive = this.isReachable && boot === this.boots
        const reply = isAlive ? this.handle(data) : undefined
        if (reply !== undefined) {
          deliver(() => socket.emit('data', reply))
        }
        return true
      },
      destroy: () => undefined,
    })
    this.socket = socket
    if (this.isReachable && this.acceptMs > 0) {
      setTimeout(() => socket.emit('connect'), this.acceptMs)
    } else if (this.isReachable) {
      deliver(() => socket.emit('connect'))
    }
    return socket as unknown as net.Socket
  }) as unknown as typeof net.createConnection

  /** Restart without closing the open connection, which stays silent from now on. */
  reboot(): void {
    this.boots += 1
  }

  /** Send a frame that nobody asked for, as after someone uses the remote. */
  announce(command: number, data: number, answer: number = ANSWER_OK): void {
    this.socket?.emit('data', Buffer.from([0x21, 1, command, answer, 1, data, 0x0d]))
  }

  /** Apply a request and build the reply, or `undefined` when none is sent. */
  private handle(request: Buffer): Buffer | undefined {
    const [, zone, command] = request
    const frame = (answer: number, ...data: number[]): Buffer | undefined => (this.isSilent
      ? undefined
      : Buffer.from([0x21, zone, command, answer, data.length, ...data, 0x0d]))

    if (this.isRefusing) {
      return frame(ANSWER_INVALID_STATE)
    }
    if (command === COMMAND_RC5) {
      const [system, key] = [request[4], request[5]]
      if (key === RC5_POWER_ON || key === RC5_POWER_OFF) {
        if (this.refusesPower) {
          return frame(ANSWER_INVALID_STATE)
        }
        this.isOn = key === RC5_POWER_ON
        return this.echoesPower ? frame(ANSWER_OK, system, key) : undefined
      }
    }
    if (command === COMMAND_POWER) {
      return frame(ANSWER_OK, this.isOn ? 1 : 0)
    }
    if (command === COMMAND_SOURCE) {
      if (!this.isOn) {
        return frame(ANSWER_INVALID_STATE)
      }
      if (request[4] !== SOURCE_QUERY) {
        this.source = request[4]
      }
      return frame(ANSWER_OK, this.source)
    }
    if (command === COMMAND_VOLUME) {
      if (!this.isOn || Date.now() < this.readyAt) {
        const refusal = frame(ANSWER_INVALID_STATE)
        this.isSilent ||= this.stallsAfterRefusal
        return refusal
      }
      if (request[4] !== VOLUME_QUERY) {
        this.volume = request[4]
        this.appliedVolumes.push(this.volume)
      }
      return frame(ANSWER_OK, this.volume)
    }
    return undefined
  }
}
