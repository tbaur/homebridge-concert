"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Typed errors for Concert protocol I/O.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtocolError = exports.SupersededError = exports.ClientClosedError = exports.ConnectionError = void 0;
/** TCP connect / write / timeout failure talking to the receiver. */
class ConnectionError extends Error {
    /**
     * True when the plugin itself held this query back or cut it short: the query
     * breaker refused it before dialing, or it made room for a HomeKit write. It
     * says nothing about the receiver, so it is not a new failure.
     */
    paused;
    /**
     * True when the receiver is known to be there: it accepted a connection but
     * did not answer, or it took a power-on moments ago. False when nothing shows
     * that it is there.
     */
    reached;
    constructor(message, options) {
        super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'ConnectionError';
        this.paused = options?.paused === true;
        this.reached = options?.reached === true;
    }
}
exports.ConnectionError = ConnectionError;
/**
 * The client was closed, normally because Homebridge is shutting down.
 *
 * A subclass of {@link ConnectionError} so every existing transport check still
 * applies, but callers can tell a deliberate shutdown from a failure and keep
 * it out of the error log.
 */
class ClientClosedError extends ConnectionError {
    constructor(message) {
        super(message);
        this.name = 'ClientClosedError';
    }
}
exports.ClientClosedError = ClientClosedError;
/**
 * A newer HomeKit write of the same kind on the same zone replaced this one.
 *
 * The older write is stopped before it is sent again, so it cannot land after
 * the newer one and undo it.
 */
class SupersededError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SupersededError';
    }
}
exports.SupersededError = SupersededError;
/** The receiver replied with a non-success answer code or an unreadable frame. */
class ProtocolError extends Error {
    /** Present when the error came from a parsed non-OK answer code. */
    answerCode;
    constructor(message, options) {
        super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'ProtocolError';
        this.answerCode = options?.answerCode;
    }
}
exports.ProtocolError = ProtocolError;
//# sourceMappingURL=index.js.map