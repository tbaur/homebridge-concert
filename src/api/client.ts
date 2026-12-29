/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview TCP client for AudioControl Concert X/XR series IP automation control.
 *
 * Keeps one TCP connection and sends every command on it. The XR drops about
 * one request in a hundred without replying, so an unanswered request is
 * written again on the same socket every {@link DEFAULT_REQUEST_RESEND_MS}.
 * The socket is dropped only when the peer closes it or nothing answers for
 * the whole request timeout, and the next command dials. Commands are
 * serialized so two requests are never in flight together.
 *
 * A set that fails says whether the receiver was there (`reached` on
 * {@link ConnectionError}), so a caller can tell a receiver that is still
 * waking from one that is gone.
 *
 * Every HomeKit write carries a {@link WriteIntent}. A newer write of the same
 * kind on the same zone makes the older one stale, and a stale write is never
 * sent again, so a background retry cannot land after the user's later choice.
 */

import net from 'node:net'

import { ClientClosedError, ConnectionError, ProtocolError, SupersededError } from '../errors'
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_CONTROL_PORT,
  DEFAULT_REQUEST_RESEND_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_ZONE,
  DIAL_CHECK_MS,
  HOMEKIT_WRITE_BUDGET_MS,
  MAX_RESPONSE_BUFFER_BYTES,
  MIN_DIAL_MS,
  POWER_STATE_TTL_MS,
  QUERY_BREAKER_BASE_COOLDOWN_MS,
  QUERY_BREAKER_FAILURE_THRESHOLD,
  QUERY_BREAKER_MAX_COOLDOWN_MS,
  RECONNECT_RESERVE_MS,
  SET_SETTLE_MS,
  SET_VERIFY_ATTEMPTS,
  STATE_QUERY_RETRIES,
  STATE_QUERY_RETRY_MS,
  WAKE_RETRY_INTERVAL_MS,
  WAKE_RETRY_TIMEOUT_MS,
} from '../settings'
import type { PluginLogger, RefreshReason } from '../types'
import { describeError } from '../utils/errors'
import {
  ANSWER_INVALID_STATE,
  ANSWER_OK,
  COMMAND_POWER,
  COMMAND_RC5,
  COMMAND_SOURCE,
  COMMAND_VOLUME,
  FRAME_START,
  buildPowerOn,
  buildPowerQuery,
  buildPowerStandby,
  buildSourceQuery,
  buildSourceSet,
  buildVolumeQuery,
  buildVolumeSet,
  describeAnswerCode,
  formatFrame,
  isPowerOn,
  isSourceFollowZone1,
  parseSource,
  parseVolume,
  rc5PayloadOf,
  resolveSourceDefinition,
  tryParseResponse,
  type ProtocolResponse,
  type SourceDefinition,
  type SourceId,
} from './protocol'

/** Responses accepted after a power set: RC5 ack, or a following Power status. */
const POWER_SET_RESPONSE_COMMANDS: readonly number[] = [COMMAND_RC5, COMMAND_POWER]

/** Responses accepted after a source set: RC5 ack, or a following Source status. */
const SOURCE_SET_RESPONSE_COMMANDS: readonly number[] = [COMMAND_RC5, COMMAND_SOURCE]

/** What one exchange with the receiver meant for the offline page. */
export type ExchangeResult = 'reply' | 'unreachable'

export interface ConcertClientOptions {
  host: string
  port?: number
  connectTimeoutMs?: number
  requestTimeoutMs?: number
  /** Resend an unanswered request on the same socket after this long. */
  requestResendMs?: number
  logger?: PluginLogger
  /** Injected for tests; defaults to `net.createConnection`. */
  createConnection?: typeof net.createConnection
  /**
   * A frame arrived, or a dial failed. A query the breaker refused before
   * dialing is not reported. Optional so the client stays usable without signals.
   */
  onExchange?: (result: ExchangeResult) => void
  /**
   * The receiver sent a power, volume or input state that nobody asked for and
   * that differs from the last one seen, as after someone used the remote. It
   * is only a hint to read again: the frame may also be a late answer.
   */
  onAnnounced?: () => void
}

/** Which receiver setting a write changes. Writes supersede others of the same kind and zone. */
export type WriteKind = 'power' | 'volume' | 'source'

/** One HomeKit write, from {@link ConcertClient.beginWrite}. */
export interface WriteIntent {
  readonly kind: WriteKind
  readonly zone: number
  /** False once a newer write of the same kind and zone has started. */
  isCurrent(): boolean
}

/** Options shared by the set methods. */
export interface SetOptions {
  /**
   * Overall budget for the set, including any post-ack verification.
   *
   * Without it a set is bounded only by the per-request connect/response
   * timeouts, so a set that falls back to verification can run for far longer
   * than the caller expects.
   */
  timeoutMs?: number
  /**
   * The HomeKit write this set belongs to. Once a newer write replaces it, the
   * set stops with a {@link SupersededError} instead of sending its command.
   */
  intent?: WriteIntent
}

/** Options for the wake-retry sets, which manage their own budget. */
export interface WhenReadyOptions {
  /** The HomeKit write this retry loop belongs to. See {@link SetOptions.intent}. */
  intent?: WriteIntent
}

/**
 * Absolute epoch-ms budget for an operation, or `undefined` for "no overall
 * budget — only the per-request connect/response timeouts apply".
 *
 * Threaded through the set + verify path so a wake-retry loop cannot overrun
 * its advertised timeout by the duration of one final in-flight attempt.
 */
type Deadline = number | undefined

/** Convert a caller's relative budget into an absolute deadline. */
function deadlineFrom(options?: SetOptions): Deadline {
  return options?.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs
}

/** Per-request knobs for {@link ConcertClient.send}. */
interface SendOptions {
  /** Overall budget the request must finish inside. */
  deadline?: Deadline
  /**
   * Extra test a candidate frame must pass. A set may be acknowledged by a
   * following *status* frame, so its payload has to agree with what was asked;
   * a frame reporting the opposite state is discarded like any other unmatched
   * frame, routing the ambiguity into settle-and-verify rather than reporting a
   * false success.
   */
  confirms?: (response: ProtocolResponse) => boolean
  /** The write this request belongs to. A stale write is not sent or resent. */
  intent?: WriteIntent
}

/** The newest HomeKit power-on of a zone, and how far it got. */
interface PowerOnRecord {
  startedAt: number
  /**
   * True once the receiver has acknowledged it or reported the zone on. A
   * repeat while the zone still boots starts out confirmed.
   */
  confirmed: boolean
  /** True once a power query has answered On since. A standby answer after that ends the wake. */
  wasSeenOn: boolean
}

/** Failed queries in a row, and the pause they led to. See {@link ConcertClient.noteUnreachable}. */
interface QueryBreaker {
  failures: number
  /** Epoch ms until which queries fail fast instead of dialing an absent receiver. */
  openUntil: number
  /** How many times it has opened without an intervening success. */
  openCount: number
}

/** One set, and how to confirm it when its acknowledgement goes missing. */
interface VerifiedSet<T> {
  /** Subject of debug lines, e.g. `Power on`, `Volume 40`, `Source CD`. */
  label: string
  kind: WriteKind
  zone: number
  /** Send the set and check its answer. Runs while holding the TCP lock. */
  write: () => Promise<void>
  /** Read the state back. Takes the TCP lock for itself. */
  read: () => Promise<T>
  /** What `read` returns once the set has taken effect. */
  expected: T
  /** The zone's power state once the set has taken effect. */
  poweredOn: boolean
  deadline: Deadline
  intent?: WriteIntent
}

/**
 * Stop a write that a newer one has replaced.
 *
 * @throws {SupersededError} when `intent` is no longer the newest write
 */
export function assertCurrent(intent: WriteIntent | undefined, label: string): void {
  if (intent !== undefined && !intent.isCurrent()) {
    throw new SupersededError(`${label} was replaced by a newer write`)
  }
}

/** Milliseconds left before `deadline`, or `undefined` when unbounded. */
function remainingMs(deadline: Deadline): number | undefined {
  return deadline === undefined ? undefined : deadline - Date.now()
}

/** True when a budget was supplied and has run out. */
function isExpired(deadline: Deadline): boolean {
  const remaining = remainingMs(deadline)
  return remaining !== undefined && remaining <= 0
}

/** Clamp a configured timeout to whatever budget is left. */
function boundedTimeout(configuredMs: number, deadline: Deadline): number {
  const remaining = remainingMs(deadline)
  return remaining === undefined ? configuredMs : Math.max(1, Math.min(configuredMs, remaining))
}

/**
 * How long a quiet control socket waits before TCP keepalive probes.
 *
 * Polls already write on this socket, so probes only matter when the receiver
 * reboots or drops the session without a FIN. Without them the next command
 * would sit until its response timeout.
 */
const CONTROL_SOCKET_KEEPALIVE_MS = 30_000

/** One in-flight exchange on the shared control socket. */
interface PendingExchange {
  request: Buffer
  /** Times `request` has been written on the current socket. */
  sends: number
  zone: number
  accepted: readonly number[]
  confirms?: (response: ProtocolResponse) => boolean
  /** `host:port zone N`, the text operators see in timeout lines. */
  target: string
  /** The write this request belongs to; checked before every resend. */
  intent?: WriteIntent
  /** RC5 system and command bytes the acknowledgement must echo, for RC5 requests. */
  rc5Echo?: Buffer
  /** False until the request bytes have been written. Earlier frames are stale. */
  armed: boolean
  settled: boolean
  session?: ControlSession
  connectTimer?: ReturnType<typeof setTimeout>
  requestTimer?: ReturnType<typeof setTimeout>
  resendTimer?: ReturnType<typeof setTimeout>
  abort: (error: Error) => void
  resolve: (response: ProtocolResponse) => void
  reject: (error: Error) => void
}

/** The receiver's control connection, reused until it fails. */
interface ControlSession {
  socket: net.Socket
  buffer: Buffer
  /** Epoch ms when the connection was dialed. */
  dialedAt: number
  /** True once the receiver has accepted the connection. */
  connected: boolean
  dropped: boolean
  pending?: PendingExchange
  onConnect?: () => void
  onData: (chunk: Buffer) => void
  onError: (error: Error) => void
  onClose: () => void
  onEnd: () => void
}

/**
 * Sends framed automation commands to an AudioControl Concert receiver over TCP.
 */
export class ConcertClient {
  /** Host exactly as configured — used for logs and error messages. */
  private readonly host: string
  /** Host handed to `net`, with any IPv6 brackets removed. */
  private readonly connectHost: string
  private readonly port: number
  private readonly connectTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly requestResendMs: number
  private readonly log: PluginLogger
  private readonly createConnection: typeof net.createConnection
  private readonly onExchange?: (result: ExchangeResult) => void
  private readonly onAnnounced?: () => void
  /** Coalesce concurrent volume queries for the same zone (poll fan-out). */
  private readonly volumeQueryInFlight = new Map<number, Promise<number>>()
  /** Coalesce concurrent source queries for the same zone (poll fan-out). */
  private readonly sourceQueryInFlight = new Map<number, Promise<SourceId>>()
  /** Last successfully observed power state per zone, with when it was seen. */
  private readonly lastPowerByZone = new Map<number, { on: boolean; seenAt: number }>()
  /** Cancels for in-flight requests, invoked by {@link close}. */
  private readonly inFlightAborts = new Set<(reason: Error) => void>()
  /** Open control connection. Absent after a timeout, error, or peer close. */
  private session?: ControlSession
  /** The newest HomeKit power-on per zone. Absent once it failed or standby replaced it. */
  private readonly powerOnByZone = new Map<number, PowerOnRecord>()
  /** Data of the last state frame per `command:zone`, to tell a change from a repeat. */
  private readonly lastStateFrames = new Map<string, Buffer>()
  /**
   * How long dials have gone unaccepted since the last accepted one, in ms.
   * Infinite after a failed dial, and until the first accepted one. See
   * {@link isReceiverThere}.
   */
  private unacceptedDialMs = Infinity
  /** Aborts pending retry sleeps and in-flight requests on shutdown. */
  private readonly shutdown = new AbortController()
  private isClosed = false
  /** Pauses the scheduled polls. Only their own failures count. */
  private pollBreaker = closedBreaker()
  /** Pauses the re-reads between polls. Every failure counts. */
  private rereadBreaker = closedBreaker()
  /** Newest write id per `kind:zone`. An intent whose id is older is stale. */
  private readonly latestWrite = new Map<string, number>()
  /**
   * Serialize TCP commands. Nested work inside an exclusive section must call
   * unlocked helpers (not public methods) to avoid deadlock.
   */
  private sendQueue: Promise<void> = Promise.resolve()

  constructor(options: ConcertClientOptions) {
    this.host = options.host
    this.connectHost = stripIpv6Brackets(options.host)
    this.port = options.port ?? DEFAULT_CONTROL_PORT
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.requestResendMs = options.requestResendMs ?? DEFAULT_REQUEST_RESEND_MS
    this.log = options.logger ?? {}
    this.createConnection = options.createConnection ?? net.createConnection
    this.onExchange = options.onExchange
    this.onAnnounced = options.onAnnounced
  }

  /**
   * @throws {RangeError} when an explicit zone is out of range. Silently
   *   coercing it would let a caller bug quietly control the wrong zone, and
   *   every other layer treats a bad zone as fatal.
   */
  private resolveZone(zone?: number): number {
    if (zone === undefined) {
      return DEFAULT_ZONE
    }
    if (zone !== 1 && zone !== 2) {
      throw new RangeError(`Zone must be 1 or 2, got ${zone}`)
    }
    return zone
  }

  /**
   * Last known power state for the zone, if a query or set has succeeded.
   * `undefined` until the first successful observation.
   */
  getLastPowerState(zone?: number): boolean | undefined {
    const seen = this.lastPowerByZone.get(this.resolveZone(zone))
    if (!seen || Date.now() - seen.seenAt > POWER_STATE_TTL_MS) {
      // Deliberately expires. A caller that skips its own query because the zone
      // was "last seen in standby" would otherwise keep re-confirming that
      // forever once the receiver became unreachable, and never report a fault.
      return undefined
    }
    return seen.on
  }

  private rememberPowerState(zone: number, on: boolean): void {
    this.lastPowerByZone.set(zone, { on, seenAt: Date.now() })
  }

  /** True when a HomeKit power-on is pending, or finished so recently that the zone may still be booting. */
  private isWaking(zone: number): boolean {
    const powerOn = this.powerOnByZone.get(zone)
    return powerOn !== undefined && Date.now() - powerOn.startedAt < WAKE_RETRY_TIMEOUT_MS
  }

  /**
   * True when the zone is in standby and no HomeKit power-on is waking it.
   *
   * A preset asks this after it failed, because a zone in standby and a zone
   * that is still booting refuse a command in the same way. The receiver is
   * asked again rather than trusting the last poll, which may be older than
   * someone's use of the remote. No answer, or a refused power query, is not a
   * reading: a zone in standby answers that query, and one that boots may not.
   */
  async isInStandby(zone?: number, options?: SetOptions): Promise<boolean> {
    const resolvedZone = this.resolveZone(zone)
    // Once the zone was seen on, the remote may have turned it off again.
    const wasSeenOn = this.powerOnByZone.get(resolvedZone)?.wasSeenOn === true
    if (this.isWaking(resolvedZone) && !wasSeenOn) {
      return false
    }
    try {
      const on = await this.readPowerState(resolvedZone, deadlineFrom(options))
      // Checked again: a power-on may have arrived while the query was out.
      return !on && !this.isWaking(resolvedZone)
    } catch (error) {
      this.log.debug?.(`Zone ${resolvedZone} standby check failed: ${describeError(error)}`)
      return false
    }
  }

  /**
   * True when the receiver took a power-on so recently that it may be booting.
   *
   * It is known to be there then, even while it answers nothing and a new
   * connection needs more than one try. Once the zone has answered that it is
   * on, silence means what it always does.
   */
  private isBooting(zone: number): boolean {
    const powerOn = this.powerOnByZone.get(zone)
    return powerOn?.confirmed === true && !powerOn.wasSeenOn && this.isWaking(zone)
  }

  /**
   * True unless something shows that the receiver is gone.
   *
   * For a write that got no answer. A receiver that lost power leaves its
   * connection open but accepts no new one, and a write keeps enough time back
   * to have one dialed. So the dials decide, and not whether a connection is
   * open when the write gives up: another write may have dropped it a moment
   * before. Dials that were cut short add up, because each one asked again.
   */
  private isReceiverThere(zone: number): boolean {
    const dialingMs = this.session === undefined ? 0 : unacceptedMs(this.session)
    return this.isBooting(zone) || this.unacceptedDialMs + dialingMs < MIN_DIAL_MS
  }

  /** How much longer the dial in progress has to go unaccepted before it decides. */
  private undecidedDialMs(): number {
    return this.session === undefined || this.session.connected
      ? 0
      : MIN_DIAL_MS - this.unacceptedDialMs - unacceptedMs(this.session)
  }

  /**
   * Start a HomeKit write of `kind` on `zone`, making any earlier one stale.
   *
   * Pass the result to every set call that belongs to this write, including a
   * background retry. A stale write is not sent or resent, and a retry loop
   * stops at its next step, so an older write cannot land after a newer one.
   */
  beginWrite(kind: WriteKind, zone?: number): WriteIntent {
    const resolvedZone = this.resolveZone(zone)
    const key = `${kind}:${resolvedZone}`
    const id = this.bumpWrite(key)
    return {
      kind,
      zone: resolvedZone,
      isCurrent: () => this.latestWrite.get(key) === id,
    }
  }

  /**
   * Make every pending write of these kinds on `zone` stale.
   *
   * Standby uses this: a volume or input still being retried for a zone that
   * was just put into standby can only fail, and would log that it did.
   */
  supersedeWrites(kinds: readonly WriteKind[], zone?: number): void {
    const resolvedZone = this.resolveZone(zone)
    for (const kind of kinds) {
      this.bumpWrite(`${kind}:${resolvedZone}`)
    }
  }

  private bumpWrite(key: string): number {
    const id = (this.latestWrite.get(key) ?? 0) + 1
    this.latestWrite.set(key, id)
    return id
  }

  /**
   * Release every resource the client owns: wake pending retry sleeps and fail
   * in-flight requests instead of letting them run out their timeouts.
   * Idempotent. After this, further requests fail fast.
   */
  close(): void {
    if (this.isClosed) {
      return
    }
    this.isClosed = true
    this.shutdown.abort()
    for (const abort of [...this.inFlightAborts]) {
      abort(new ClientClosedError('Client closed before the request completed'))
    }
    this.inFlightAborts.clear()
    if (this.session) {
      this.retireSession(this.session)
    }
  }

  /**
   * Fail fast while the query breaker is open.
   *
   * An absent receiver otherwise costs every accessory a full connect+retry
   * cycle on every poll tick, which can consume most of the poll interval.
   * Only queries consult the breaker — a HomeKit set is a deliberate user
   * action and always gets to try. A re-read waits out both pauses, a
   * scheduled poll only its own.
   */
  private assertQueryAllowed(reason: RefreshReason): void {
    const { pollBreaker, rereadBreaker } = this
    const breaker = reason === 'poll' || pollBreaker.openUntil > rereadBreaker.openUntil
      ? pollBreaker
      : rereadBreaker
    const cooldownRemaining = breaker.openUntil - Date.now()
    if (cooldownRemaining <= 0) {
      return
    }
    throw new ConnectionError(
      `${this.host}:${this.port} unreachable for ${breaker.failures} `
      + `consecutive queries; pausing polls for ${Math.ceil(cooldownRemaining / 1000)}s`,
      { paused: true },
    )
  }

  /**
   * Tell the offline page what this exchange was.
   *
   * No argument means a frame arrived. A paused query is not an exchange:
   * the breaker returned before dialing.
   */
  private observeExchange(error?: Error): void {
    if (this.onExchange === undefined) {
      return
    }
    if (error === undefined || error instanceof ProtocolError) {
      this.onExchange('reply')
      return
    }
    if (error instanceof ConnectionError && !error.paused) {
      this.onExchange('unreachable')
    }
  }

  /** False once a query got no answer, or nothing accepted a dial, until the receiver is back. */
  get isAnswering(): boolean {
    return this.rereadBreaker.failures === 0 && this.unacceptedDialMs < MIN_DIAL_MS
  }

  /** A completed exchange proves the receiver is reachable; reset the breaker. */
  private noteReachable(): void {
    if (this.rereadBreaker.failures > 0) {
      this.log.debug?.(
        `${this.host}:${this.port} reachable again after `
        + `${this.rereadBreaker.failures} failed queries`,
      )
    }
    this.pollBreaker = closedBreaker()
    this.rereadBreaker = closedBreaker()
  }

  /**
   * Count a transport failure and open the breaker once the threshold is hit.
   *
   * The cool-off grows once per *opening*, not once per failed query. One poll
   * sweep issues a query per command type, so counting per query advanced the
   * backoff several steps at a time and pushed recovery minutes past the point
   * the receiver came back.
   *
   * Only a scheduled poll may pause the polls. Someone who keeps opening the
   * Home app in an outage would otherwise use up the dials, and the polls that
   * count toward the offline page would all find polling paused. The re-reads
   * that person sets off get a pause of their own, so that they do not dial a
   * receiver that says nothing over and over.
   */
  private noteUnreachable(reason: RefreshReason): void {
    this.countFailure(this.rereadBreaker, 're-reads')
    if (reason === 'poll') {
      this.countFailure(this.pollBreaker, 'polls')
    }
  }

  private countFailure(breaker: QueryBreaker, paused: string): void {
    breaker.failures += 1
    if (breaker.failures < QUERY_BREAKER_FAILURE_THRESHOLD || Date.now() < breaker.openUntil) {
      return
    }
    const cooldownMs = Math.min(
      QUERY_BREAKER_BASE_COOLDOWN_MS * 2 ** breaker.openCount,
      QUERY_BREAKER_MAX_COOLDOWN_MS,
    )
    breaker.openCount += 1
    breaker.openUntil = Date.now() + cooldownMs
    this.log.debug?.(
      `Pausing ${paused} of ${this.host}:${this.port} for ${Math.round(cooldownMs / 1000)}s`,
    )
  }

  /**
   * Run a query, keeping the breaker state in sync. Only transport failures
   * count as unreachable. A ProtocolError means the receiver answered, so it
   * closes the breaker just as a success does.
   */
  private async trackQuery<T>(reason: RefreshReason, run: () => Promise<T>): Promise<T> {
    this.assertQueryAllowed(reason)
    try {
      const result = await run()
      this.noteReachable()
      return result
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.noteReachable()
      } else if (error instanceof ConnectionError && !error.paused) {
        this.noteUnreachable(reason)
      }
      throw error
    }
  }

  /**
   * Run `fn` with exclusive access to the TCP send path.
   *
   * The wait for the lock counts against `deadline`. Without that, a HomeKit
   * write queued behind slow polls of a waking receiver blocks far past its
   * budget, and HAP reports the plugin as slowing down Homebridge.
   */
  private withExclusive<T>(fn: () => Promise<T>, deadline?: Deadline): Promise<T> {
    const turn = this.sendQueue
    const run = this.waitForTurn(turn, deadline).then(fn)
    this.sendQueue = turn.then(() => run.then(() => undefined, () => undefined))
    return run
  }

  /**
   * Resolve when `turn` settles, or reject if `deadline` passes first.
   *
   * A query that is still unanswered when only the reserve is left has to make
   * room. HomeKit reads start queries, so one is often under way when a switch
   * is tapped, and on a dead connection it would use up the whole write.
   */
  private waitForTurn(turn: Promise<void>, deadline: Deadline): Promise<void> {
    const remaining = remainingMs(deadline)
    if (remaining === undefined) {
      return turn
    }
    return new Promise((resolve, reject) => {
      let isAbandoned = false
      const reserveMs = reconnectReserve(deadline)
      const interruptTimer = reserveMs > 0
        ? setTimeout(() => this.interruptQuery(), remaining - reserveMs)
        : undefined
      interruptTimer?.unref?.()
      const timer = setTimeout(() => {
        isAbandoned = true
        reject(new ConnectionError(
          `Timed out waiting for earlier commands to ${this.host}:${this.port} to finish`,
        ))
      }, Math.max(0, remaining))
      timer.unref?.()
      void turn.then(() => {
        clearTimeout(interruptTimer)
        clearTimeout(timer)
        if (!isAbandoned) {
          resolve()
        }
      })
    })
  }

  /** Give up on the query in flight, if there is one, so that a write can go first. */
  private interruptQuery(): void {
    const pending = this.session?.pending
    // Only a set has an acknowledgement to confirm.
    if (pending === undefined || pending.confirms !== undefined) {
      return
    }
    this.rejectPending(pending, new ConnectionError(
      `Query to ${pending.target} made room for a HomeKit write`,
      { paused: true },
    ))
  }

  /**
   * Retry a ConnectionError once, on a new connection.
   *
   * A single dropped request never gets here: {@link writeRequest} resends it
   * on the same socket. Reaching this means the socket failed or stayed silent
   * for the whole request timeout, so it was dropped and this dials again.
   *
   * An attempt that {@link interruptQuery} cut short does not count. It had no
   * fair try, and a few quick taps would otherwise use up every check of a
   * power command that is being confirmed.
   */
  private async withQueryRetry<T>(
    operation: string,
    run: () => Promise<T>,
    deadline?: Deadline,
  ): Promise<T> {
    const attempts = 1 + STATE_QUERY_RETRIES
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await run()
      } catch (error) {
        lastError = error
        if (error instanceof ConnectionError && error.paused) {
          attempt -= 1
        }
        const isLastAttempt = attempt >= attempts
        if (!(error instanceof ConnectionError) || isLastAttempt || isExpired(deadline)) {
          throw error
        }
        this.log.debug?.(
          `${operation} failed (${error.message}); retrying `
          + `(${attempt}/${STATE_QUERY_RETRIES})`,
        )
        await this.sleep(boundedTimeout(STATE_QUERY_RETRY_MS, deadline))
      }
    }
    throw lastError
  }

  /** Retry sleep that wakes early on shutdown and never holds the event loop open. */
  private sleep(ms: number): Promise<void> {
    return sleep(ms, this.shutdown.signal)
  }

  /**
   * Query whether the zone is powered on.
   *
   * An unanswered request is resent on the same socket; a socket that stays
   * silent for the whole timeout is dropped and the query retried once.
   */
  async getPowerState(zone?: number, reason: RefreshReason = 'poll'): Promise<boolean> {
    const resolvedZone = this.resolveZone(zone)
    return this.trackQuery(reason, () => this.readPowerState(resolvedZone))
  }

  /**
   * Query power with one retry.
   *
   * The retry policy sits *outside* the TCP lock and each attempt takes it
   * briefly, so the delay between attempts does not block other commands.
   */
  private async readPowerState(zone: number, deadline?: Deadline): Promise<boolean> {
    const on = await this.withQueryRetry('Power query', () => this.withExclusive(async () => {
      const response = await this.send(buildPowerQuery(zone), COMMAND_POWER, zone, { deadline })
      this.assertOk(response, 'power query')
      return isPowerOn(response.data)
    }, deadline), deadline)
    this.rememberPowerState(zone, on)
    const powerOn = this.powerOnByZone.get(zone)
    if (on && powerOn) {
      powerOn.wasSeenOn = true
    } else if (powerOn?.wasSeenOn === true) {
      // Turned off with the remote since. Nothing is waking the zone now.
      this.powerOnByZone.delete(zone)
    }
    return on
  }

  /** Power the zone on (discrete RC5 Power On). */
  async powerOn(zone?: number): Promise<void> {
    const resolvedZone = this.resolveZone(zone)
    return this.withExclusive(async () => {
      await this.powerOnUnlocked(resolvedZone)
      this.rememberPowerState(resolvedZone, true)
    })
  }

  private async powerOnUnlocked(
    zone: number,
    deadline?: Deadline,
    intent?: WriteIntent,
  ): Promise<void> {
    const response = await this.send(
      buildPowerOn(zone),
      POWER_SET_RESPONSE_COMMANDS,
      zone,
      { deadline, confirms: confirmsPowerState(true), intent },
    )
    this.assertOk(response, 'power on')
  }

  /** Put the zone into standby (discrete RC5 Power Off). */
  async powerStandby(zone?: number): Promise<void> {
    const resolvedZone = this.resolveZone(zone)
    return this.withExclusive(async () => {
      await this.powerStandbyUnlocked(resolvedZone)
      this.rememberPowerState(resolvedZone, false)
    })
  }

  private async powerStandbyUnlocked(
    zone: number,
    deadline?: Deadline,
    intent?: WriteIntent,
  ): Promise<void> {
    const response = await this.send(
      buildPowerStandby(zone),
      POWER_SET_RESPONSE_COMMANDS,
      zone,
      { deadline, confirms: confirmsPowerState(false), intent },
    )
    this.assertOk(response, 'standby')
  }

  /**
   * Set power from a boolean HomeKit On value.
   *
   * XR units sometimes apply RC5 Power On/Off without returning a frame (socket
   * stays open until our timeout). When the ack is missing, settle briefly and
   * confirm via Power query before failing the HomeKit write.
   */
  async setPower(on: boolean, zone?: number, options?: SetOptions): Promise<void> {
    const resolvedZone = this.resolveZone(zone)
    const deadline = deadlineFrom(options)
    const intent = options?.intent
    // Recorded before the first await, so a preset written in the same scene
    // knows the zone is waking even if its own command goes out first.
    const earlier = this.powerOnByZone.get(resolvedZone)
    const powerOn: PowerOnRecord | undefined = on
      ? { startedAt: Date.now(), confirmed: this.isBooting(resolvedZone), wasSeenOn: false }
      : undefined
    if (powerOn) {
      this.powerOnByZone.set(resolvedZone, powerOn)
    } else {
      this.powerOnByZone.delete(resolvedZone)
    }
    try {
      await this.setWithVerify({
        label: `Power ${on ? 'on' : 'standby'}`,
        kind: 'power',
        zone: resolvedZone,
        write: () => (on
          ? this.powerOnUnlocked(resolvedZone, deadline, intent)
          : this.powerStandbyUnlocked(resolvedZone, deadline, intent)),
        read: () => this.readPowerState(resolvedZone, deadline),
        expected: on,
        poweredOn: on,
        deadline,
        intent,
      })
      if (powerOn) {
        powerOn.confirmed = true
      }
    } catch (error) {
      // A power-on that failed wakes nothing, but the zone may still be booting
      // from an earlier one. A newer one keeps its own record.
      if (powerOn && this.powerOnByZone.get(resolvedZone) === powerOn) {
        if (earlier?.confirmed === true) {
          this.powerOnByZone.set(resolvedZone, earlier)
        } else {
          this.powerOnByZone.delete(resolvedZone)
        }
      }
      throw error
    }
  }

  /**
   * Send a set, and confirm it by reading the state back if its ack is missing.
   *
   * Only the write holds the TCP lock. Verification takes the lock once per
   * query, so a settle pause never blocks polls or other HomeKit writes.
   */
  private async setWithVerify<T>(set: VerifiedSet<T>): Promise<void> {
    const { intent } = set
    if (intent !== undefined && (intent.kind !== set.kind || intent.zone !== set.zone)) {
      throw new RangeError(
        `${set.label}: intent is for ${intent.kind} on zone ${intent.zone}, `
        + `not ${set.kind} on zone ${set.zone}`,
      )
    }
    try {
      await this.withExclusive(set.write, set.deadline)
    } catch (error) {
      if (error instanceof ProtocolError) {
        // The receiver said no, but it answered, so it is reachable.
        this.noteReachable()
        if (!(await this.isPowerSetAnyway(set, error))) {
          throw error
        }
      } else if (error instanceof ConnectionError && !(error instanceof ClientClosedError)) {
        this.log.debug?.(`${set.label} ack missing (${error.message}); verifying`)
        await this.verifyAfterMissingAck(set, error)
      } else {
        throw error
      }
    }
    this.rememberPowerState(set.zone, set.poweredOn)
    this.noteReachable()
  }

  /**
   * True when a power command was refused although the zone is as asked.
   *
   * A booting zone may refuse everything, also a second Power On from a scene
   * that runs while it boots. The power state tells that from a real refusal.
   * When that cannot be read either, the command is sent again every
   * {@link WAKE_RETRY_INTERVAL_MS}, as a volume is, except within a HomeKit
   * write. Only a refused command: one that met silence may have been taken,
   * and sending it again later would undo someone's use of the remote.
   *
   * @throws {ConnectionError} when the power state cannot be read in time, so
   *   the caller confirms it later instead of reporting a failure
   */
  private async isPowerSetAnyway<T>(set: VerifiedSet<T>, refusal: ProtocolError): Promise<boolean> {
    if (set.kind !== 'power' || refusal.answerCode !== ANSWER_INVALID_STATE) {
      return false
    }
    try {
      return await set.read() === set.expected
    } catch (error) {
      if (error instanceof ClientClosedError) {
        throw error
      }
      if ((remainingMs(set.deadline) ?? 0) > HOMEKIT_WRITE_BUDGET_MS) {
        await this.sleep(WAKE_RETRY_INTERVAL_MS)
        await this.setWithVerify(set)
        return true
      }
      throw new ConnectionError(
        `${set.label} was refused, and the power state could not be read`,
        { cause: error, reached: true },
      )
    }
  }

  /**
   * Query the absolute volume level (0–99) for the zone.
   *
   * Concurrent callers for the same zone share one in-flight query so a poll
   * tick with multiple volume-preset accessories does not open N sockets.
   * Retries once on ConnectionError (same as power query).
   */
  async getVolume(zone?: number, reason: RefreshReason = 'poll'): Promise<number> {
    const resolvedZone = this.resolveZone(zone)
    const existing = this.volumeQueryInFlight.get(resolvedZone)
    if (existing) {
      return existing
    }

    const pending = this.trackQuery(reason, () => this.readVolume(resolvedZone))
      .finally(() => {
        this.volumeQueryInFlight.delete(resolvedZone)
      })

    this.volumeQueryInFlight.set(resolvedZone, pending)
    return pending
  }

  private async readVolume(zone: number, deadline?: Deadline): Promise<number> {
    return this.withQueryRetry('Volume query', () => this.withExclusive(async () => {
      const response = await this.send(buildVolumeQuery(zone), COMMAND_VOLUME, zone, { deadline })
      this.assertOk(response, 'volume query')
      return parseVolume(response.data)
    }, deadline), deadline)
  }

  /**
   * Set the absolute volume level (0–99) for the zone.
   *
   * When the set ack is missing (ConnectionError), settle and confirm via
   * volume query before failing — matching power-set resilience.
   */
  async setVolume(level: number, zone?: number, options?: SetOptions): Promise<void> {
    const resolvedZone = this.resolveZone(zone)
    const deadline = deadlineFrom(options)
    const intent = options?.intent
    return this.setWithVerify({
      label: `Volume ${level}`,
      kind: 'volume',
      zone: resolvedZone,
      write: async () => {
        const response = await this.send(
          buildVolumeSet(resolvedZone, level),
          COMMAND_VOLUME,
          resolvedZone,
          { deadline, confirms: confirmsVolume(level), intent },
        )
        this.assertOk(response, 'volume set')
      },
      read: () => this.readVolume(resolvedZone, deadline),
      expected: level,
      // Volume is only accepted while powered; keep standby-skip accurate.
      poweredOn: true,
      deadline,
      intent,
    })
  }

  /**
   * Set volume, retrying politely while the receiver finishes waking.
   *
   * Cold boot often reports power On before volume is accepted (`0x85` / timeouts).
   * Retries every {@link WAKE_RETRY_INTERVAL_MS} until success or
   * {@link WAKE_RETRY_TIMEOUT_MS}, so Shortcuts can Set Volume without a fixed Wait.
   * Each attempt takes the TCP lock briefly; the wait between attempts does not.
   */
  async setVolumeWhenReady(
    level: number,
    zone?: number,
    options?: WhenReadyOptions,
  ): Promise<void> {
    const resolvedZone = this.resolveZone(zone)
    const intent = options?.intent
    return this.applyWhenReady(
      `Volume ${level}`,
      (timeoutMs) => this.setVolume(level, resolvedZone, { timeoutMs, intent }),
      intent,
    )
  }

  /**
   * Retry `apply` on not-ready errors until the wake window closes.
   *
   * @param label - Subject of the debug lines, e.g. `Volume 57`
   * @param apply - Performs one attempt, bounded by the remaining budget
   * @param intent - Stops the loop once a newer write replaces this one
   */
  private async applyWhenReady(
    label: string,
    apply: (timeoutMs: number) => Promise<void>,
    intent?: WriteIntent,
  ): Promise<void> {
    const deadline = Date.now() + WAKE_RETRY_TIMEOUT_MS
    let attempt = 0

    for (;;) {
      this.assertNotClosed()
      assertCurrent(intent, label)
      attempt += 1
      try {
        // The budget bounds the attempt itself, not just the gap between
        // attempts, so the total wait cannot overrun the advertised window.
        await apply(deadline - Date.now())
        if (attempt > 1) {
          this.log.debug?.(`${label} set after ${attempt} attempts (receiver ready)`)
        }
        return
      } catch (error) {
        const remaining = deadline - Date.now()
        if (!isReceiverNotReadyError(error) || remaining <= 0) {
          throw error
        }
        this.log.debug?.(
          `${label} attempt ${attempt} failed (${describeError(error)}); retrying`,
        )
        await this.sleep(Math.min(WAKE_RETRY_INTERVAL_MS, remaining))
      }
    }
  }

  /**
   * Query the current input source id for the zone.
   *
   * Concurrent callers for the same zone share one in-flight query.
   * Retries once on ConnectionError (same as power / volume query).
   */
  async getSource(zone?: number, reason: RefreshReason = 'poll'): Promise<SourceId> {
    const resolvedZone = this.resolveZone(zone)
    const existing = this.sourceQueryInFlight.get(resolvedZone)
    if (existing) {
      return existing
    }

    const pending = this.trackQuery(reason, () => this.readSource(resolvedZone))
      .finally(() => {
        this.sourceQueryInFlight.delete(resolvedZone)
      })

    this.sourceQueryInFlight.set(resolvedZone, pending)
    return pending
  }

  private async readSource(zone: number, deadline?: Deadline): Promise<SourceId> {
    return this.withQueryRetry('Source query', () => this.withExclusive(async () => {
      const response = await this.send(buildSourceQuery(zone), COMMAND_SOURCE, zone, { deadline })
      this.assertOk(response, 'source query')
      // Zone 2 may report Follow Zone 1 (0x00) — resolve the effective input.
      // Both queries stay inside one exclusive section so the pair is atomic.
      if (isSourceFollowZone1(response.data)) {
        if (zone === 1) {
          throw new ProtocolError('Source is Follow Zone 1 (unexpected for zone 1)')
        }
        const z1 = await this.send(buildSourceQuery(1), COMMAND_SOURCE, 1, { deadline })
        this.assertOk(z1, 'source query (zone 1 follow)')
        if (isSourceFollowZone1(z1.data)) {
          throw new ProtocolError('Zone 1 source is Follow Zone 1 (invalid)')
        }
        return parseSource(z1.data).id
      }
      return parseSource(response.data).id
    }, deadline), deadline)
  }

  /**
   * Select an input source for the zone (discrete RC5 source key).
   *
   * When the set ack is missing (ConnectionError), settle and confirm via
   * source query before failing — matching power/volume set resilience.
   *
   * @param source - Source id (`cd`), label (`CD`), or definition
   */
  async setSource(
    source: SourceId | string | SourceDefinition,
    zone?: number,
    options?: SetOptions,
  ): Promise<void> {
    const resolved = coerceSourceDefinition(source)
    const resolvedZone = this.resolveZone(zone)
    const deadline = deadlineFrom(options)
    const intent = options?.intent
    return this.setWithVerify({
      label: `Source ${resolved.label}`,
      kind: 'source',
      zone: resolvedZone,
      write: async () => {
        const response = await this.send(
          buildSourceSet(resolvedZone, resolved),
          SOURCE_SET_RESPONSE_COMMANDS,
          resolvedZone,
          { deadline, confirms: confirmsSource(resolved.id), intent },
        )
        this.assertOk(response, 'source set')
      },
      read: () => this.readSource(resolvedZone, deadline),
      expected: resolved.id,
      poweredOn: true,
      deadline,
      intent,
    })
  }

  /**
   * Select a source, retrying politely while the receiver finishes waking.
   *
   * Same wake window as {@link setVolumeWhenReady} so Shortcuts can Set Input
   * after power-on without a fixed Wait.
   */
  async setSourceWhenReady(
    source: SourceId | string | SourceDefinition,
    zone?: number,
    options?: WhenReadyOptions,
  ): Promise<void> {
    const resolved = coerceSourceDefinition(source)
    const resolvedZone = this.resolveZone(zone)
    const intent = options?.intent
    return this.applyWhenReady(
      `Source ${resolved.label}`,
      (timeoutMs) => this.setSource(resolved, resolvedZone, { timeoutMs, intent }),
      intent,
    )
  }

  /** Stop a wake-retry loop promptly when Homebridge is shutting down. */
  private assertNotClosed(): void {
    if (this.isClosed) {
      throw new ClientClosedError('Client closed while waiting for the receiver')
    }
  }

  /**
   * Poll state until it matches what a set intended, after a missing ack.
   *
   * The first check runs immediately: reaching here means a request timeout has
   * already elapsed, so the amp has had longer than {@link SET_SETTLE_MS} to
   * apply the change. Only re-checks pause. Each query re-acquires the TCP lock
   * on its own, so the pauses do not block other traffic.
   *
   * @param missingAck - Why the set is unconfirmed. Thrown when no check
   *   confirms it, with `reached` as it is known by then.
   * @throws {ClientClosedError} when Homebridge shuts down mid-check
   * @throws {ConnectionError} when the state never matched
   * @throws {SupersededError} when a newer write replaces this one mid-check
   */
  private async verifyAfterMissingAck<T>(
    set: VerifiedSet<T>,
    missingAck: ConnectionError,
  ): Promise<void> {
    const { label, deadline } = set
    let checkError: unknown
    for (let attempt = 0; attempt < SET_VERIFY_ATTEMPTS; attempt++) {
      if (attempt > 0 && !(await this.settleBeforeRecheck(deadline))) {
        break
      }
      if (isExpired(deadline) || this.shutdown.signal.aborted) {
        break
      }
      // Outside the try: a newer write is an answer, not a failed check.
      assertCurrent(set.intent, label)
      try {
        if (await set.read() === set.expected) {
          this.log.debug?.(`${label} verified after missing ack`)
          return
        }
      } catch (verifyError) {
        this.log.debug?.(
          `${label} verify attempt ${attempt + 1} failed: ${describeError(verifyError)}`,
        )
        if (verifyError instanceof ClientClosedError) {
          throw verifyError
        }
        checkError = verifyError
      }
    }

    // A dial that got its turn late has not decided yet. HAP waits longer than that.
    while (this.undecidedDialMs() > 0) {
      await this.sleep(DIAL_CHECK_MS)
    }
    this.assertNotClosed()
    const isThere = this.isReceiverThere(set.zone)
    if (isThere === missingAck.reached) {
      throw missingAck
    }
    throw isThere
      ? new ConnectionError(missingAck.message, { cause: missingAck.cause, reached: true })
      : new ConnectionError(
        `${this.host}:${this.port} stopped answering and did not accept a new connection`,
        { cause: checkError },
      )
  }

  /** Pause before re-checking; false when the budget ran out or we are closing. */
  private async settleBeforeRecheck(deadline: Deadline): Promise<boolean> {
    if (isExpired(deadline)) {
      return false
    }
    await this.sleep(boundedTimeout(SET_SETTLE_MS, deadline))
    return !this.shutdown.signal.aborted && !isExpired(deadline)
  }

  private assertOk(response: ProtocolResponse, operation: string): void {
    if (response.answerCode !== ANSWER_OK) {
      throw new ProtocolError(
        `${operation} rejected: ${describeAnswerCode(response.answerCode)}`,
        { answerCode: response.answerCode },
      )
    }
  }

  /**
   * Write one request frame on the shared control socket and resolve with the
   * first matching response. The socket stays open. A timeout, error, or peer
   * close drops it so the next command dials again.
   *
   * @param expectedCommands - Accept the first response whose command is in this list
   *   (RC5 set may reply with 0x08, and often also emits a Power 0x00 status)
   * @param zone - Zone expected on matching response frames
   * @param options.confirms - Extra test a candidate frame must pass. A set may
   *   be acknowledged by a following status frame, so the payload has to agree
   *   with what was asked. A frame reporting the opposite state is discarded,
   *   which routes the ambiguity into settle-and-verify rather than caching
   *   the inverse of reality.
   */
  private send(
    request: Buffer,
    expectedCommands: number | readonly number[],
    zone: number,
    options: SendOptions = {},
  ): Promise<ProtocolResponse> {
    const { deadline, confirms, intent } = options
    const { host, port } = this
    // Not `Array.isArray`: it narrows a readonly tuple to `any[]`, which would
    // make the `accepted.includes` check below unchecked in a strict codebase.
    const accepted: readonly number[] = typeof expectedCommands === 'number'
      ? [expectedCommands]
      : expectedCommands
    if (accepted.length === 0) {
      // Otherwise every frame is discarded and the request can only time out.
      throw new RangeError('send() requires at least one expected response command')
    }
    if (this.isClosed) {
      return Promise.reject(new ClientClosedError('Client is closed'))
    }
    if (intent !== undefined && !intent.isCurrent()) {
      return Promise.reject(new SupersededError(
        `${intent.kind} write to ${host}:${port} zone ${zone} was replaced by a newer write`,
      ))
    }
    if (isExpired(deadline)) {
      // Not reported to `onExchange`: nothing was dialed, so this says nothing
      // about whether the receiver is reachable.
      return Promise.reject(
        new ConnectionError(`Ran out of time waiting for ${host}:${port} to become ready`),
      )
    }
    this.log.debug?.(`→ ${host}:${port} ${formatFrame(request)}`)

    return new Promise((resolve, reject) => {
      const pending: PendingExchange = {
        request,
        sends: 0,
        zone,
        accepted,
        confirms,
        target: `${host}:${port} zone ${zone}`,
        intent,
        rc5Echo: rc5PayloadOf(request),
        armed: false,
        settled: false,
        abort: () => undefined,
        resolve,
        reject,
      }
      const abort = (error: Error): void => {
        this.rejectPending(pending, error)
      }
      pending.abort = abort
      this.inFlightAborts.add(abort)
      this.startExchange(pending, deadline)
    })
  }

  /** Reuse the open socket, or dial when the last one was dropped. */
  private startExchange(pending: PendingExchange, deadline: Deadline): void {
    const existing = this.usableSession()
    if (existing) {
      this.armAndWrite(existing, pending, deadline, reconnectReserve(deadline))
      return
    }
    this.dial(pending, deadline)
  }

  /**
   * The live session, or `undefined` when there is nothing worth writing to.
   * A socket the peer already killed is retired here so its listeners do not
   * linger after {@link dial} replaces it.
   */
  private usableSession(): ControlSession | undefined {
    const session = this.session
    if (!session) {
      return undefined
    }
    const alive = !session.dropped
      && session.socket.destroyed !== true
      && session.socket.writable !== false
    if (alive) {
      return session
    }
    this.retireSession(session)
    return undefined
  }

  /** Open a new control connection for `pending` and write once it connects. */
  private dial(pending: PendingExchange, deadline: Deadline): void {
    const { host, port, connectHost } = this
    let socket: net.Socket
    try {
      socket = this.createConnection({ host: connectHost, port })
    } catch (error) {
      // e.g. an option rejected by net before any socket/timer exists.
      this.rejectPending(pending, new ConnectionError(
        `Connection to ${host}:${port} failed: ${describeError(error)}`,
        { cause: error },
      ))
      return
    }
    if (!socket) {
      this.rejectPending(pending, new ConnectionError(
        `Connection to ${host}:${port} produced no socket`,
      ))
      return
    }

    const session = this.bindSession(socket)
    this.session = session
    pending.session = session
    session.pending = pending

    const onConnect = (): void => {
      socket.off('connect', onConnect)
      if (pending.connectTimer) {
        clearTimeout(pending.connectTimer)
        pending.connectTimer = undefined
      }
      session.connected = true
      this.unacceptedDialMs = 0
      this.armAndWrite(session, pending, deadline)
    }
    session.onConnect = onConnect
    // At least as long as a write keeps back for it, or it would not show
    // whether the receiver is there.
    const connectMs = Math.max(
      boundedTimeout(this.connectTimeoutMs, deadline),
      RECONNECT_RESERVE_MS - this.unacceptedDialMs,
    )
    pending.connectTimer = setTimeout(() => {
      this.rejectPending(pending, new ConnectionError(`Timed out connecting to ${pending.target}`))
    }, connectMs)

    socket.on('connect', onConnect)
    socket.on('data', session.onData)
    socket.on('error', session.onError)
    socket.on('close', session.onClose)
    socket.on('end', session.onEnd)
  }

  /** Attach the session's listeners. They stay for the life of the socket. */
  private bindSession(socket: net.Socket): ControlSession {
    // Test fakes are EventEmitters, not real sockets, and lack these.
    const withOptions = socket as Partial<Pick<net.Socket, 'setNoDelay' | 'setKeepAlive'>>
    withOptions.setNoDelay?.(true)
    withOptions.setKeepAlive?.(true, CONTROL_SOCKET_KEEPALIVE_MS)

    const session: ControlSession = {
      socket,
      buffer: Buffer.alloc(0),
      dialedAt: Date.now(),
      connected: false,
      dropped: false,
      onData: () => undefined,
      onError: () => undefined,
      onClose: () => undefined,
      onEnd: () => undefined,
    }
    session.onData = (chunk: Buffer) => {
      this.handleData(session, chunk)
    }
    session.onError = (error: Error) => {
      this.handleSocketError(session, error)
    }
    session.onClose = () => {
      this.handleSocketClose(session)
    }
    session.onEnd = () => {
      this.handleSocketClose(session)
    }
    return session
  }

  /**
   * Arm the response timer and write. Stale bytes from earlier traffic are dropped.
   *
   * @param reserveMs - Part of the budget to leave unused, for what comes after
   *   an unanswered request
   */
  private armAndWrite(
    session: ControlSession,
    pending: PendingExchange,
    deadline: Deadline,
    reserveMs = 0,
  ): void {
    if (pending.settled || session.dropped) {
      return
    }
    session.pending = pending
    pending.session = session
    // Anything already buffered arrived before this request. Matching it would
    // report whatever the receiver said last, not the answer to this write.
    session.buffer = Buffer.alloc(0)
    pending.armed = true
    // Recomputed here so connect + response together stay inside the budget.
    pending.requestTimer = setTimeout(() => {
      this.rejectPending(pending, new ConnectionError(
        `Timed out waiting for a response from ${pending.target}`
        + ` (sent ${pending.sends}x)${describePartialResponse(session.buffer)}`,
        { reached: true },
      ))
    }, boundedTimeout(
      this.requestTimeoutMs,
      deadline === undefined ? undefined : deadline - reserveMs,
    ))

    this.writeRequest(session, pending)
  }

  /**
   * Write the request, and write it again on the same socket while no reply
   * arrives. Every command this client sends is a query or a discrete set, so
   * a duplicate write changes nothing on the receiver.
   */
  private writeRequest(session: ControlSession, pending: PendingExchange): void {
    if (pending.settled || session.dropped) {
      return
    }
    if (pending.sends > 0 && pending.intent !== undefined && !pending.intent.isCurrent()) {
      // A newer write is waiting for the lock. Stop repeating this one so it
      // goes out sooner. Rejecting also drops the socket, so a late reply to
      // this request cannot be read as the newer write's acknowledgement.
      this.rejectPending(pending, new SupersededError(
        `Request to ${pending.target} was replaced by a newer write`,
      ))
      return
    }
    pending.sends += 1
    if (pending.sends > 1) {
      this.log.debug?.(
        `No reply from ${pending.target} after ${this.requestResendMs}ms; `
        + `resending on the same connection (send ${pending.sends})`,
      )
    }
    if (this.requestResendMs > 0) {
      pending.resendTimer = setTimeout(() => {
        this.writeRequest(session, pending)
      }, this.requestResendMs)
    }

    session.socket.write(pending.request, (writeError) => {
      if (!writeError || pending.settled) {
        return
      }
      this.rejectPending(pending, new ConnectionError(
        `Failed to write to ${pending.target}: ${writeError.message}`,
        { cause: writeError, reached: true },
      ))
    })
  }

  /** Fold `chunk` into the session buffer and take the first frame that matches. */
  private handleData(session: ControlSession, chunk: Buffer): void {
    if (session.dropped) {
      return
    }
    session.buffer = Buffer.concat([session.buffer, chunk])
    let remaining = session.buffer
    while (remaining.length > 0) {
      const parsed = tryParseResponse(remaining)
      if (!parsed) {
        // Drop bytes before the first start byte so noise cannot accumulate
        // and be rescanned on every subsequent chunk.
        const nextStart = remaining.indexOf(FRAME_START)
        session.buffer = nextStart < 0 ? Buffer.alloc(0) : remaining.subarray(nextStart)
        break
      }
      remaining = remaining.subarray(parsed.consumed)
      session.buffer = remaining
      if (this.acceptFrame(session, parsed.response)) {
        return
      }
    }

    // Checked after draining so a valid frame at the head of an oversized
    // chunk is still honored; only unparseable residue trips the cap.
    if (!session.dropped && session.buffer.length > MAX_RESPONSE_BUFFER_BYTES) {
      this.failOversized(session)
    }
  }

  /**
   * Apply one parsed frame to the in-flight exchange.
   *
   * @returns true when the exchange is complete and the caller should stop
   */
  private acceptFrame(session: ControlSession, response: ProtocolResponse): boolean {
    const pending = session.pending
    if (!pending?.armed || pending.settled) {
      this.log.debug?.(
        `Ignoring unsolicited frame cmd=0x${response.command.toString(16)} `
        + `from ${this.host}:${this.port}`,
      )
      this.noteUnaskedState(response)
      return false
    }
    if (response.zone !== pending.zone || !pending.accepted.includes(response.command)) {
      const expected = pending.accepted.map((cmd) => `0x${cmd.toString(16)}`).join('|')
      this.log.debug?.(
        `Ignoring unmatched frame zone=${response.zone} cmd=0x${response.command.toString(16)} `
        + `(expected zone=${pending.zone} cmd=${expected})`,
      )
      this.noteUnaskedState(response)
      return false
    }
    // An RC5 acknowledgement echoes the system and command bytes it answers.
    // One that echoes different bytes belongs to an earlier RC5 request, such
    // as the second reply to a request that was resent, so it confirms nothing.
    if (
      response.command === COMMAND_RC5
      && pending.rc5Echo !== undefined
      && response.data.length > 0
      && !response.data.equals(pending.rc5Echo)
    ) {
      this.log.debug?.(
        `Ignoring RC5 acknowledgement for another command: data=${formatFrame(response.data)} `
        + `(expected ${formatFrame(pending.rc5Echo)})`,
      )
      return false
    }
    // Only an OK frame needs its payload checked. A non-OK answer code is a
    // definitive rejection and must reach `assertOk` rather than being
    // discarded as unconfirming, which would turn it into a timeout.
    if (pending.confirms && response.answerCode === ANSWER_OK && !pending.confirms(response)) {
      this.log.debug?.(
        'Ignoring frame that does not confirm the request: cmd=0x'
        + `${response.command.toString(16)} data=${formatFrame(response.data)}`,
      )
      return false
    }
    this.rememberStateFrame(response)
    this.succeedPending(pending, response)
    return true
  }

  /** Pass on that a state frame nobody asked for says something new. */
  private noteUnaskedState(response: ProtocolResponse): void {
    if (this.rememberStateFrame(response)) {
      // Any frame shows that it is there, so the read this asks for may dial.
      this.noteReachable()
      this.onAnnounced?.()
    }
  }

  /**
   * Remember what a state frame said.
   *
   * @returns true when it carries a state and differs from the last one for
   *   that setting. A second answer to a request that was resent does not.
   */
  private rememberStateFrame({ command, zone, answerCode, data }: ProtocolResponse): boolean {
    if (answerCode !== ANSWER_OK || !STATE_COMMANDS.has(command)) {
      return false
    }
    const key = `${command}:${zone}`
    const isNew = this.lastStateFrames.get(key)?.equals(data) !== true
    this.lastStateFrames.set(key, Buffer.from(data))
    return isNew
  }

  /** Give up on a stream that will never parse. Drops the socket either way. */
  private failOversized(session: ControlSession): void {
    const pending = session.pending
    const target = pending?.target ?? `${this.host}:${this.port}`
    const error = new ProtocolError(
      `Response from ${target} exceeded ${MAX_RESPONSE_BUFFER_BYTES} bytes`,
    )
    if (pending && !pending.settled) {
      this.rejectPending(pending, error)
      return
    }
    this.retireSession(session)
  }

  /** Complete the exchange and leave the socket open for the next command. */
  private succeedPending(pending: PendingExchange, response: ProtocolResponse): void {
    if (pending.settled) {
      return
    }
    pending.settled = true
    this.clearPendingTimers(pending)
    this.inFlightAborts.delete(pending.abort)
    if (pending.session) {
      pending.session.pending = undefined
    }
    this.observeExchange()
    this.log.debug?.(
      `← ${this.host}:${this.port} cmd=0x${response.command.toString(16)} `
      + `answer=${describeAnswerCode(response.answerCode)} data=${formatFrame(response.data)}`,
    )
    pending.resolve(response)
  }

  /**
   * Fail the exchange and drop the socket.
   *
   * By now the request was resent on this socket for the whole timeout with no
   * reply, or the socket errored or closed, so it is not reused. The query
   * retry dials a new one.
   */
  private rejectPending(pending: PendingExchange, error: Error): void {
    if (pending.settled) {
      return
    }
    pending.settled = true
    this.clearPendingTimers(pending)
    this.inFlightAborts.delete(pending.abort)
    const session = pending.session
    if (session) {
      session.pending = undefined
      this.retireSession(session)
    }
    this.observeExchange(error)
    pending.reject(error)
  }

  private clearPendingTimers(pending: PendingExchange): void {
    if (pending.connectTimer) {
      clearTimeout(pending.connectTimer)
      pending.connectTimer = undefined
    }
    if (pending.requestTimer) {
      clearTimeout(pending.requestTimer)
      pending.requestTimer = undefined
    }
    if (pending.resendTimer) {
      clearTimeout(pending.resendTimer)
      pending.resendTimer = undefined
    }
  }

  private handleSocketError(session: ControlSession, error: Error): void {
    if (!session.connected) {
      this.unacceptedDialMs = Infinity
    }
    const pending = session.pending
    if (pending && !pending.settled) {
      this.rejectPending(pending, new ConnectionError(
        `Connection to ${pending.target} failed: ${error.message}`,
        { cause: error, reached: session.connected },
      ))
      return
    }
    this.log.debug?.(
      `Control connection to ${this.host}:${this.port} failed: ${error.message}`,
    )
    this.retireSession(session)
  }

  private handleSocketClose(session: ControlSession): void {
    if (session.dropped) {
      return
    }
    if (!session.connected) {
      this.unacceptedDialMs = Infinity
    }
    const pending = session.pending
    if (pending && !pending.settled) {
      this.rejectPending(pending, new ConnectionError(
        `Connection to ${pending.target} closed before a response arrived`,
        { reached: session.connected },
      ))
      return
    }
    this.retireSession(session)
  }

  /**
   * Forget `session` and destroy its socket.
   *
   * Listeners this session added are removed first. `destroy()` can still emit
   * `error`, and Node rethrows that when nothing is listening, which would take
   * down the whole Homebridge process. `removeAllListeners()` is not used: it
   * would also strip the listeners net.Socket installs for its own lifecycle.
   */
  private retireSession(session: ControlSession): void {
    if (session.dropped) {
      return
    }
    session.dropped = true
    this.unacceptedDialMs += unacceptedMs(session)
    if (this.session === session) {
      this.session = undefined
    }
    session.pending = undefined
    const { socket } = session
    if (session.onConnect) {
      socket.off('connect', session.onConnect)
    }
    socket.off('data', session.onData)
    socket.off('error', session.onError)
    socket.off('close', session.onClose)
    socket.off('end', session.onEnd)
    socket.on('error', (late: Error) => {
      this.log.debug?.(`Socket error after teardown for ${this.host}:${this.port}: ${late.message}`)
    })
    socket.destroy()
  }
}

/**
 * How much of a budget to keep back while waiting on a connection that was
 * already open. See {@link RECONNECT_RESERVE_MS}.
 *
 * Nothing is kept back from a budget too small to share. That is a set that
 * waited for the lock, so the connection was in use a moment ago.
 */
function reconnectReserve(deadline: Deadline): number {
  const remaining = remainingMs(deadline)
  return remaining !== undefined && remaining >= 2 * RECONNECT_RESERVE_MS
    ? RECONNECT_RESERVE_MS
    : 0
}

/** How long a dial has gone unaccepted, in ms. Zero for an accepted connection. */
function unacceptedMs(session: ControlSession): number {
  return session.connected ? 0 : Date.now() - session.dialedAt
}

/** A query breaker that has counted nothing yet. */
function closedBreaker(): QueryBreaker {
  return { failures: 0, openUntil: 0, openCount: 0 }
}

/** Commands whose answer is the state of a setting. An RC5 echo only repeats a key. */
const STATE_COMMANDS: ReadonlySet<number> = new Set([COMMAND_POWER, COMMAND_VOLUME, COMMAND_SOURCE])

/** Bytes of an unparseable partial response to include in an error message. */
const MAX_PARTIAL_RESPONSE_HINT_BYTES = 32

/**
 * Describe whatever arrived before a timeout, without pasting the whole buffer.
 *
 * The buffer holds up to {@link MAX_RESPONSE_BUFFER_BYTES}, and this message is
 * logged at warn level — a chatty or mismatched peer would otherwise turn every
 * poll failure into a multi-kilobyte log line.
 */
function describePartialResponse(buffer: Buffer): string {
  if (buffer.length === 0) {
    return ''
  }
  const shown = formatFrame(buffer.subarray(0, MAX_PARTIAL_RESPONSE_HINT_BYTES))
  const omitted = buffer.length - MAX_PARTIAL_RESPONSE_HINT_BYTES
  return omitted > 0
    ? ` (received ${shown} +${omitted} more bytes)`
    : ` (received ${shown})`
}

/**
 * Unwrap a bracketed IPv6 literal (`[fe80::1]` → `fe80::1`).
 *
 * Config accepts the bracketed form, but `net.createConnection` passes `host`
 * straight to `dns.lookup`, which never strips brackets and would fail with
 * ENOTFOUND on an otherwise valid address.
 */
function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Accept an RC5 ack, or a Power status frame that agrees with the requested state.
 *
 * A `0x00` status frame is a legitimate acknowledgement of an RC5 power command,
 * but only if it reports the state we asked for. One reporting the opposite means
 * the command has not taken effect (yet), and treating it as success would cache
 * the inverse of reality.
 */
function confirmsPowerState(expectedOn: boolean) {
  return (response: ProtocolResponse): boolean => {
    if (response.command !== COMMAND_POWER) {
      return true
    }
    try {
      return isPowerOn(response.data) === expectedOn
    } catch {
      return false
    }
  }
}

/** Accept an RC5 ack, or a Source status frame that reports the requested input. */
function confirmsSource(expected: SourceId) {
  return (response: ProtocolResponse): boolean => {
    if (response.command !== COMMAND_SOURCE) {
      return true
    }
    try {
      return parseSource(response.data).id === expected
    } catch {
      return false
    }
  }
}

/** Accept a Volume status frame only when it echoes the requested level. */
function confirmsVolume(expectedLevel: number) {
  return (response: ProtocolResponse): boolean => {
    try {
      return parseVolume(response.data) === expectedLevel
    } catch {
      return false
    }
  }
}

/**
 * Transport failures that mean the receiver is absent, not merely asleep.
 *
 * Retrying these for the full wake window just re-dials a host that is not
 * there; a waking receiver accepts the connection and then stalls or answers
 * `0x85`, which is what the retry loop is for.
 */
const PERMANENT_CONNECT_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
])

/** True when a set failure is likely due to wake / not-ready state. */
export function isReceiverNotReadyError(error: unknown): boolean {
  if (error instanceof ClientClosedError) {
    // Shutting down: there is no receiver left to wait for.
    return false
  }
  if (error instanceof ConnectionError) {
    const code = (error.cause as { code?: unknown } | undefined)?.code
    return typeof code !== 'string' || !PERMANENT_CONNECT_CODES.has(code)
  }
  return error instanceof ProtocolError && error.answerCode === ANSWER_INVALID_STATE
}

/**
 * True when a set failed but the receiver is there, so it may only be waking.
 *
 * This decides whether a HomeKit write may be answered before it is done. A
 * receiver that never accepted a connection is not waking, and telling HomeKit
 * the write worked would show a state that nothing is going to produce.
 */
export function isReceiverWaking(error: unknown): boolean {
  return isReceiverNotReadyError(error)
    && !(error instanceof ConnectionError && !error.reached)
}

function coerceSourceDefinition(
  source: SourceId | string | SourceDefinition,
): SourceDefinition {
  if (typeof source === 'object' && source !== null && 'id' in source && 'queryCode' in source) {
    return source
  }
  const resolved = resolveSourceDefinition(String(source))
  if (!resolved) {
    throw new RangeError(`Unknown source "${String(source)}"`)
  }
  return resolved
}

/**
 * Delay that resolves early on abort and never keeps Node alive on its own.
 *
 * Without `unref`, a pending wake-retry pause delays Homebridge shutdown by up
 * to the full retry interval.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()

    function onAbort(): void {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
