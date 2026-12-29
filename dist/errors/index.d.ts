/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Typed errors for Concert protocol I/O.
 */
/** TCP connect / write / timeout failure talking to the receiver. */
export declare class ConnectionError extends Error {
    /**
     * True when the plugin itself held this query back or cut it short: the query
     * breaker refused it before dialing, or it made room for a HomeKit write. It
     * says nothing about the receiver, so it is not a new failure.
     */
    readonly paused: boolean;
    /**
     * True when the receiver is known to be there: it accepted a connection but
     * did not answer, or it took a power-on moments ago. False when nothing shows
     * that it is there.
     */
    readonly reached: boolean;
    constructor(message: string, options?: {
        cause?: unknown;
        paused?: boolean;
        reached?: boolean;
    });
}
/**
 * The client was closed, normally because Homebridge is shutting down.
 *
 * A subclass of {@link ConnectionError} so every existing transport check still
 * applies, but callers can tell a deliberate shutdown from a failure and keep
 * it out of the error log.
 */
export declare class ClientClosedError extends ConnectionError {
    constructor(message: string);
}
/**
 * A newer HomeKit write of the same kind on the same zone replaced this one.
 *
 * The older write is stopped before it is sent again, so it cannot land after
 * the newer one and undo it.
 */
export declare class SupersededError extends Error {
    constructor(message: string);
}
/** The receiver replied with a non-success answer code or an unreadable frame. */
export declare class ProtocolError extends Error {
    /** Present when the error came from a parsed non-OK answer code. */
    readonly answerCode?: number;
    constructor(message: string, options?: {
        cause?: unknown;
        answerCode?: number;
    });
}
//# sourceMappingURL=index.d.ts.map