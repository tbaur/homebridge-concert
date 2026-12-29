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
import net from 'node:net';
import type { PluginLogger, RefreshReason } from '../types';
import { type SourceDefinition, type SourceId } from './protocol';
/** What one exchange with the receiver meant for the offline page. */
export type ExchangeResult = 'reply' | 'unreachable';
export interface ConcertClientOptions {
    host: string;
    port?: number;
    connectTimeoutMs?: number;
    requestTimeoutMs?: number;
    /** Resend an unanswered request on the same socket after this long. */
    requestResendMs?: number;
    logger?: PluginLogger;
    /** Injected for tests; defaults to `net.createConnection`. */
    createConnection?: typeof net.createConnection;
    /**
     * A frame arrived, or a dial failed. A query the breaker refused before
     * dialing is not reported. Optional so the client stays usable without signals.
     */
    onExchange?: (result: ExchangeResult) => void;
    /**
     * The receiver sent a power, volume or input state that nobody asked for and
     * that differs from the last one seen, as after someone used the remote. It
     * is only a hint to read again: the frame may also be a late answer.
     */
    onAnnounced?: () => void;
}
/** Which receiver setting a write changes. Writes supersede others of the same kind and zone. */
export type WriteKind = 'power' | 'volume' | 'source';
/** One HomeKit write, from {@link ConcertClient.beginWrite}. */
export interface WriteIntent {
    readonly kind: WriteKind;
    readonly zone: number;
    /** False once a newer write of the same kind and zone has started. */
    isCurrent(): boolean;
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
    timeoutMs?: number;
    /**
     * The HomeKit write this set belongs to. Once a newer write replaces it, the
     * set stops with a {@link SupersededError} instead of sending its command.
     */
    intent?: WriteIntent;
}
/** Options for the wake-retry sets, which manage their own budget. */
export interface WhenReadyOptions {
    /** The HomeKit write this retry loop belongs to. See {@link SetOptions.intent}. */
    intent?: WriteIntent;
}
/**
 * Stop a write that a newer one has replaced.
 *
 * @throws {SupersededError} when `intent` is no longer the newest write
 */
export declare function assertCurrent(intent: WriteIntent | undefined, label: string): void;
/**
 * Sends framed automation commands to an AudioControl Concert receiver over TCP.
 */
export declare class ConcertClient {
    /** Host exactly as configured — used for logs and error messages. */
    private readonly host;
    /** Host handed to `net`, with any IPv6 brackets removed. */
    private readonly connectHost;
    private readonly port;
    private readonly connectTimeoutMs;
    private readonly requestTimeoutMs;
    private readonly requestResendMs;
    private readonly log;
    private readonly createConnection;
    private readonly onExchange?;
    private readonly onAnnounced?;
    /** Coalesce concurrent volume queries for the same zone (poll fan-out). */
    private readonly volumeQueryInFlight;
    /** Coalesce concurrent source queries for the same zone (poll fan-out). */
    private readonly sourceQueryInFlight;
    /** Last successfully observed power state per zone, with when it was seen. */
    private readonly lastPowerByZone;
    /** Cancels for in-flight requests, invoked by {@link close}. */
    private readonly inFlightAborts;
    /** Open control connection. Absent after a timeout, error, or peer close. */
    private session?;
    /** The newest HomeKit power-on per zone. Absent once it failed or standby replaced it. */
    private readonly powerOnByZone;
    /** Data of the last state frame per `command:zone`, to tell a change from a repeat. */
    private readonly lastStateFrames;
    /**
     * How long dials have gone unaccepted since the last accepted one, in ms.
     * Infinite after a failed dial, and until the first accepted one. See
     * {@link isReceiverThere}.
     */
    private unacceptedDialMs;
    /** Aborts pending retry sleeps and in-flight requests on shutdown. */
    private readonly shutdown;
    private isClosed;
    /** Pauses the scheduled polls. Only their own failures count. */
    private pollBreaker;
    /** Pauses the re-reads between polls. Every failure counts. */
    private rereadBreaker;
    /** Newest write id per `kind:zone`. An intent whose id is older is stale. */
    private readonly latestWrite;
    /**
     * Serialize TCP commands. Nested work inside an exclusive section must call
     * unlocked helpers (not public methods) to avoid deadlock.
     */
    private sendQueue;
    constructor(options: ConcertClientOptions);
    /**
     * @throws {RangeError} when an explicit zone is out of range. Silently
     *   coercing it would let a caller bug quietly control the wrong zone, and
     *   every other layer treats a bad zone as fatal.
     */
    private resolveZone;
    /**
     * Last known power state for the zone, if a query or set has succeeded.
     * `undefined` until the first successful observation.
     */
    getLastPowerState(zone?: number): boolean | undefined;
    private rememberPowerState;
    /** True when a HomeKit power-on is pending, or finished so recently that the zone may still be booting. */
    private isWaking;
    /**
     * True when the zone is in standby and no HomeKit power-on is waking it.
     *
     * A preset asks this after it failed, because a zone in standby and a zone
     * that is still booting refuse a command in the same way. The receiver is
     * asked again rather than trusting the last poll, which may be older than
     * someone's use of the remote. No answer, or a refused power query, is not a
     * reading: a zone in standby answers that query, and one that boots may not.
     */
    isInStandby(zone?: number, options?: SetOptions): Promise<boolean>;
    /**
     * True when the receiver took a power-on so recently that it may be booting.
     *
     * It is known to be there then, even while it answers nothing and a new
     * connection needs more than one try. Once the zone has answered that it is
     * on, silence means what it always does.
     */
    private isBooting;
    /**
     * True unless something shows that the receiver is gone.
     *
     * For a write that got no answer. A receiver that lost power leaves its
     * connection open but accepts no new one, and a write keeps enough time back
     * to have one dialed. So the dials decide, and not whether a connection is
     * open when the write gives up: another write may have dropped it a moment
     * before. Dials that were cut short add up, because each one asked again.
     */
    private isReceiverThere;
    /** How much longer the dial in progress has to go unaccepted before it decides. */
    private undecidedDialMs;
    /**
     * Start a HomeKit write of `kind` on `zone`, making any earlier one stale.
     *
     * Pass the result to every set call that belongs to this write, including a
     * background retry. A stale write is not sent or resent, and a retry loop
     * stops at its next step, so an older write cannot land after a newer one.
     */
    beginWrite(kind: WriteKind, zone?: number): WriteIntent;
    /**
     * Make every pending write of these kinds on `zone` stale.
     *
     * Standby uses this: a volume or input still being retried for a zone that
     * was just put into standby can only fail, and would log that it did.
     */
    supersedeWrites(kinds: readonly WriteKind[], zone?: number): void;
    private bumpWrite;
    /**
     * Release every resource the client owns: wake pending retry sleeps and fail
     * in-flight requests instead of letting them run out their timeouts.
     * Idempotent. After this, further requests fail fast.
     */
    close(): void;
    /**
     * Fail fast while the query breaker is open.
     *
     * An absent receiver otherwise costs every accessory a full connect+retry
     * cycle on every poll tick, which can consume most of the poll interval.
     * Only queries consult the breaker — a HomeKit set is a deliberate user
     * action and always gets to try. A re-read waits out both pauses, a
     * scheduled poll only its own.
     */
    private assertQueryAllowed;
    /**
     * Tell the offline page what this exchange was.
     *
     * No argument means a frame arrived. A paused query is not an exchange:
     * the breaker returned before dialing.
     */
    private observeExchange;
    /** False once a query got no answer, or nothing accepted a dial, until the receiver is back. */
    get isAnswering(): boolean;
    /** A completed exchange proves the receiver is reachable; reset the breaker. */
    private noteReachable;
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
    private noteUnreachable;
    private countFailure;
    /**
     * Run a query, keeping the breaker state in sync. Only transport failures
     * count as unreachable. A ProtocolError means the receiver answered, so it
     * closes the breaker just as a success does.
     */
    private trackQuery;
    /**
     * Run `fn` with exclusive access to the TCP send path.
     *
     * The wait for the lock counts against `deadline`. Without that, a HomeKit
     * write queued behind slow polls of a waking receiver blocks far past its
     * budget, and HAP reports the plugin as slowing down Homebridge.
     */
    private withExclusive;
    /**
     * Resolve when `turn` settles, or reject if `deadline` passes first.
     *
     * A query that is still unanswered when only the reserve is left has to make
     * room. HomeKit reads start queries, so one is often under way when a switch
     * is tapped, and on a dead connection it would use up the whole write.
     */
    private waitForTurn;
    /** Give up on the query in flight, if there is one, so that a write can go first. */
    private interruptQuery;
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
    private withQueryRetry;
    /** Retry sleep that wakes early on shutdown and never holds the event loop open. */
    private sleep;
    /**
     * Query whether the zone is powered on.
     *
     * An unanswered request is resent on the same socket; a socket that stays
     * silent for the whole timeout is dropped and the query retried once.
     */
    getPowerState(zone?: number, reason?: RefreshReason): Promise<boolean>;
    /**
     * Query power with one retry.
     *
     * The retry policy sits *outside* the TCP lock and each attempt takes it
     * briefly, so the delay between attempts does not block other commands.
     */
    private readPowerState;
    /** Power the zone on (discrete RC5 Power On). */
    powerOn(zone?: number): Promise<void>;
    private powerOnUnlocked;
    /** Put the zone into standby (discrete RC5 Power Off). */
    powerStandby(zone?: number): Promise<void>;
    private powerStandbyUnlocked;
    /**
     * Set power from a boolean HomeKit On value.
     *
     * XR units sometimes apply RC5 Power On/Off without returning a frame (socket
     * stays open until our timeout). When the ack is missing, settle briefly and
     * confirm via Power query before failing the HomeKit write.
     */
    setPower(on: boolean, zone?: number, options?: SetOptions): Promise<void>;
    /**
     * Send a set, and confirm it by reading the state back if its ack is missing.
     *
     * Only the write holds the TCP lock. Verification takes the lock once per
     * query, so a settle pause never blocks polls or other HomeKit writes.
     */
    private setWithVerify;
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
    private isPowerSetAnyway;
    /**
     * Query the absolute volume level (0–99) for the zone.
     *
     * Concurrent callers for the same zone share one in-flight query so a poll
     * tick with multiple volume-preset accessories does not open N sockets.
     * Retries once on ConnectionError (same as power query).
     */
    getVolume(zone?: number, reason?: RefreshReason): Promise<number>;
    private readVolume;
    /**
     * Set the absolute volume level (0–99) for the zone.
     *
     * When the set ack is missing (ConnectionError), settle and confirm via
     * volume query before failing — matching power-set resilience.
     */
    setVolume(level: number, zone?: number, options?: SetOptions): Promise<void>;
    /**
     * Set volume, retrying politely while the receiver finishes waking.
     *
     * Cold boot often reports power On before volume is accepted (`0x85` / timeouts).
     * Retries every {@link WAKE_RETRY_INTERVAL_MS} until success or
     * {@link WAKE_RETRY_TIMEOUT_MS}, so Shortcuts can Set Volume without a fixed Wait.
     * Each attempt takes the TCP lock briefly; the wait between attempts does not.
     */
    setVolumeWhenReady(level: number, zone?: number, options?: WhenReadyOptions): Promise<void>;
    /**
     * Retry `apply` on not-ready errors until the wake window closes.
     *
     * @param label - Subject of the debug lines, e.g. `Volume 57`
     * @param apply - Performs one attempt, bounded by the remaining budget
     * @param intent - Stops the loop once a newer write replaces this one
     */
    private applyWhenReady;
    /**
     * Query the current input source id for the zone.
     *
     * Concurrent callers for the same zone share one in-flight query.
     * Retries once on ConnectionError (same as power / volume query).
     */
    getSource(zone?: number, reason?: RefreshReason): Promise<SourceId>;
    private readSource;
    /**
     * Select an input source for the zone (discrete RC5 source key).
     *
     * When the set ack is missing (ConnectionError), settle and confirm via
     * source query before failing — matching power/volume set resilience.
     *
     * @param source - Source id (`cd`), label (`CD`), or definition
     */
    setSource(source: SourceId | string | SourceDefinition, zone?: number, options?: SetOptions): Promise<void>;
    /**
     * Select a source, retrying politely while the receiver finishes waking.
     *
     * Same wake window as {@link setVolumeWhenReady} so Shortcuts can Set Input
     * after power-on without a fixed Wait.
     */
    setSourceWhenReady(source: SourceId | string | SourceDefinition, zone?: number, options?: WhenReadyOptions): Promise<void>;
    /** Stop a wake-retry loop promptly when Homebridge is shutting down. */
    private assertNotClosed;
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
    private verifyAfterMissingAck;
    /** Pause before re-checking; false when the budget ran out or we are closing. */
    private settleBeforeRecheck;
    private assertOk;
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
    private send;
    /** Reuse the open socket, or dial when the last one was dropped. */
    private startExchange;
    /**
     * The live session, or `undefined` when there is nothing worth writing to.
     * A socket the peer already killed is retired here so its listeners do not
     * linger after {@link dial} replaces it.
     */
    private usableSession;
    /** Open a new control connection for `pending` and write once it connects. */
    private dial;
    /** Attach the session's listeners. They stay for the life of the socket. */
    private bindSession;
    /**
     * Arm the response timer and write. Stale bytes from earlier traffic are dropped.
     *
     * @param reserveMs - Part of the budget to leave unused, for what comes after
     *   an unanswered request
     */
    private armAndWrite;
    /**
     * Write the request, and write it again on the same socket while no reply
     * arrives. Every command this client sends is a query or a discrete set, so
     * a duplicate write changes nothing on the receiver.
     */
    private writeRequest;
    /** Fold `chunk` into the session buffer and take the first frame that matches. */
    private handleData;
    /**
     * Apply one parsed frame to the in-flight exchange.
     *
     * @returns true when the exchange is complete and the caller should stop
     */
    private acceptFrame;
    /** Pass on that a state frame nobody asked for says something new. */
    private noteUnaskedState;
    /**
     * Remember what a state frame said.
     *
     * @returns true when it carries a state and differs from the last one for
     *   that setting. A second answer to a request that was resent does not.
     */
    private rememberStateFrame;
    /** Give up on a stream that will never parse. Drops the socket either way. */
    private failOversized;
    /** Complete the exchange and leave the socket open for the next command. */
    private succeedPending;
    /**
     * Fail the exchange and drop the socket.
     *
     * By now the request was resent on this socket for the whole timeout with no
     * reply, or the socket errored or closed, so it is not reused. The query
     * retry dials a new one.
     */
    private rejectPending;
    private clearPendingTimers;
    private handleSocketError;
    private handleSocketClose;
    /**
     * Forget `session` and destroy its socket.
     *
     * Listeners this session added are removed first. `destroy()` can still emit
     * `error`, and Node rethrows that when nothing is listening, which would take
     * down the whole Homebridge process. `removeAllListeners()` is not used: it
     * would also strip the listeners net.Socket installs for its own lifecycle.
     */
    private retireSession;
}
/** True when a set failure is likely due to wake / not-ready state. */
export declare function isReceiverNotReadyError(error: unknown): boolean;
/**
 * True when a set failed but the receiver is there, so it may only be waking.
 *
 * This decides whether a HomeKit write may be answered before it is done. A
 * receiver that never accepted a connection is not waking, and telling HomeKit
 * the write worked would show a state that nothing is going to produce.
 */
export declare function isReceiverWaking(error: unknown): boolean;
//# sourceMappingURL=client.d.ts.map