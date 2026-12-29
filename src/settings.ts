/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Plugin-wide constants for AudioControl Concert IP control.
 */

import { describeError } from './utils/errors'

/** Name used to register the plugin with Homebridge (must match package.json name). */
export const PLUGIN_NAME = 'homebridge-concert'

/** Platform identifier referenced in the user's Homebridge config. */
export const PLATFORM_NAME = 'Concert'

/** Prefix used when generating stable HAP accessory UUIDs. */
export const UUID_PREFIX = 'concert-'

/**
 * Default TCP port for AudioControl X/XR series IP automation control.
 *
 * @see AudioControl X/XR Series user manual — Automation Integration
 */
export const DEFAULT_CONTROL_PORT = 50_000

/** Default zone for automation commands (Zone 1 / master). */
export const DEFAULT_ZONE = 1

/** Default model shown in HomeKit Accessory Information. */
export const DEFAULT_MODEL = 'AudioControl Concert XR-8S'

/** Manufacturer shown in HomeKit Accessory Information. */
export const MANUFACTURER = 'AudioControl'

/** Minimum absolute volume level (X/XR protocol). */
export const MIN_VOLUME = 0

/** Maximum absolute volume level (X/XR protocol, 0x63). */
export const MAX_VOLUME = 99

/** Default polling interval (seconds) for refreshing accessory state. */
export const DEFAULT_REFRESH_RATE_SEC = 90

/** Minimum allowed polling interval (seconds). */
export const MIN_REFRESH_RATE_SEC = 5

/**
 * Maximum allowed polling interval (seconds), i.e. 24 hours.
 *
 * Chosen as a sanity limit rather than a technical boundary: the hard ceiling is
 * `2^31 - 1` ms (about 24.8 days), above which Node collapses a `setInterval`
 * delay to 1 ms and turns a huge refreshRate into a poll storm. Capping well
 * below that leaves the clamp obviously safe.
 */
export const MAX_REFRESH_RATE_SEC = 86_400

/**
 * Shortest time between two re-reads that HomeKit reads set off.
 *
 * Opening the Home app reads every switch at once, and a home hub reads them
 * now and then, so one walk has to serve them all. Reads that come sooner share
 * one more walk when this time is over.
 */
export const READ_REFRESH_GAP_MS = 5_000

/**
 * How long the receiver must be quiet after it announced a change before the
 * switches are read again. Turning the volume knob announces every step.
 */
export const ANNOUNCED_SETTLE_MS = 500

/** Lowest valid TCP port. */
export const MIN_TCP_PORT = 1

/** Highest valid TCP port. */
export const MAX_TCP_PORT = 65_535

/** Maximum length of a DNS name in text form (RFC 1035 caps the wire form at 255 octets). */
export const MAX_HOSTNAME_LENGTH = 253

/**
 * Longest name or model HomeKit will accept without truncating.
 *
 * HAP silently truncates a longer string and emits a characteristic warning for
 * every affected accessory on every restart.
 */
export const MAX_ACCESSORY_TEXT_LENGTH = 64

/**
 * How long to wait for a command response before failing the request.
 * AudioControl docs say the unit answers within 3 seconds.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000

/**
 * How long to wait for a reply before writing the same request again on the
 * same connection, until {@link DEFAULT_REQUEST_TIMEOUT_MS} runs out.
 *
 * Measured on an XR-8S: replies take about 130 ms, and about one request in a
 * hundred gets no reply at all. A resend on the same socket is answered at
 * normal speed. Dropping the socket and dialing again is what turned each
 * dropped request into a failed poll.
 */
export const DEFAULT_REQUEST_RESEND_MS = 1_000

/**
 * How long to wait between verification attempts after a missing set ack.
 * XR units often apply RC5 / volume changes without echoing a frame while the
 * amp transitions; a short settle avoids racing the status query.
 */
export const SET_SETTLE_MS = 1_500

/**
 * How many state queries to make after a missing set ack, across power,
 * volume, and source sets.
 */
export const SET_VERIFY_ATTEMPTS = 2

/**
 * Extra state-query attempts after a ConnectionError, on a new connection.
 * A single dropped request is already resent on the same socket
 * ({@link DEFAULT_REQUEST_RESEND_MS}); this covers a socket that went dead.
 * Used for power, volume, and source queries.
 */
export const STATE_QUERY_RETRIES = 1

/** Delay before retrying a timed-out / closed state query. */
export const STATE_QUERY_RETRY_MS = 500

/**
 * Consecutive query failures before the client stops dialing a receiver that
 * looks absent. Sets always bypass the breaker, so a deliberate HomeKit action
 * is never refused — this only stops the poll loop from burning the whole
 * interval on connect timeouts when the unit is unplugged or off-network.
 */
export const QUERY_BREAKER_FAILURE_THRESHOLD = 3

/** First cool-off once the query breaker opens; doubles per further failure. */
export const QUERY_BREAKER_BASE_COOLDOWN_MS = 30_000

/** Ceiling for the query breaker cool-off. */
export const QUERY_BREAKER_MAX_COOLDOWN_MS = 600_000

/**
 * Consecutive poll failures before an accessory stops asserting its last known
 * value and reports HomeKit "No Response". Short streaks keep the old value so
 * a single timeout does not make the switch flicker.
 */
export const POLL_FAILURES_BEFORE_UNKNOWN = 3

/**
 * Unreachable poll cycles before `receiver-offline` pages.
 *
 * The same count that makes one switch report No Response. Here it is one
 * count for the receiver, and only a cycle that dialed and got no reply
 * counts. A rejected command does not.
 */
export const UNREACHABLE_POLLS_BEFORE_PAGE = POLL_FAILURES_BEFORE_UNKNOWN

/**
 * How often to repeat the warn-level poll failure line. Without this a receiver
 * offline for days is represented by one log line from the moment it went down.
 */
export const POLL_FAILURE_REWARN_MS = 3_600_000

/**
 * How long a HomeKit write may block before HAP gives up on it.
 *
 * HAP-NodeJS warns at `Accessory.TIMEOUT_WARNING` (3s) and abandons the write
 * at `TIMEOUT_WARNING + TIMEOUT_AFTER_WARNING` (9s total), returning
 * `OPERATION_TIMED_OUT` to the controller and discarding whatever the handler
 * eventually returns. So a set has to answer well inside that window and finish
 * any longer work in the background.
 *
 * Kept just under the warning. It has to hold one resend on the open connection
 * and then {@link RECONNECT_RESERVE_MS}.
 */
export const HOMEKIT_WRITE_BUDGET_MS = 2_800

/**
 * Part of a write's budget kept back to connect again when the open connection
 * stays silent.
 *
 * A receiver that lost power leaves the connection open, and its silence looks
 * the same as that of a receiver that is busy waking. A new connection tells
 * them apart: only a receiver that is there accepts one. A LAN connect takes
 * milliseconds, but one whose first packet is lost takes a second longer, which
 * is when the system sends it again. The wait that remains still covers one
 * resend ({@link DEFAULT_REQUEST_RESEND_MS}).
 */
export const RECONNECT_RESERVE_MS = 1_300

/**
 * How long dials must go unaccepted to show that the receiver is gone.
 *
 * A write can get its turn with only a moment left, and a dial cut off then
 * proves nothing. Long enough for the system to send a lost first packet again,
 * after a second. This has to stay below {@link RECONNECT_RESERVE_MS}, which is
 * what a write keeps back for its dial.
 */
export const MIN_DIAL_MS = 1_150

/** How often a write that is out of time looks whether the dial has decided. */
export const DIAL_CHECK_MS = 50

/**
 * Overall budget for a power set, including post-ack verification.
 *
 * Unbounded, the write plus two verification rounds can run for ~52s — long
 * past the point HAP stopped listening.
 */
export const POWER_SET_TIMEOUT_MS = HOMEKIT_WRITE_BUDGET_MS

/**
 * How long a cached power reading may be trusted when a preset decides the zone
 * is in standby and reports Off without querying.
 *
 * Without an expiry, a receiver unplugged while last seen in standby would let
 * every preset re-confirm Off forever and never reach "No Response".
 */
export const POWER_STATE_TTL_MS = 5 * 60_000

/**
 * Wake-retry window shared by volume and source sets, and how long after a
 * power-on a zone still counts as waking.
 *
 * Cold boot often reports power On before volume or input changes are accepted
 * (`0x85` / timeouts), so a HomeKit write retries politely rather than failing.
 * One set of constants rather than per-command copies: the two paths have never
 * had a reason to differ, and separate names implied a tunability that did not
 * exist.
 */

/** Delay between attempts while waiting for the receiver to finish waking. */
export const WAKE_RETRY_INTERVAL_MS = 2_000

/**
 * Maximum time a HomeKit preset On write will wait for the receiver to accept
 * the command (Shortcuts can block on this instead of a fixed Wait).
 */
export const WAKE_RETRY_TIMEOUT_MS = 60_000

/** {@link WAKE_RETRY_TIMEOUT_MS} in whole seconds, for log messages. */
export const WAKE_RETRY_TIMEOUT_SEC = WAKE_RETRY_TIMEOUT_MS / 1_000

/**
 * Overall budget for the out-of-band power confirm.
 *
 * The same window the preset sets get, so every background set has one declared
 * ceiling: the per-request timeouts alone would let the confirm run for ~52s,
 * and the switch skips its polls for as long as the confirm is pending.
 */
export const POWER_CONFIRM_TIMEOUT_MS = WAKE_RETRY_TIMEOUT_MS

/**
 * How long to stay quiet about a still-waking receiver before the not-ready
 * info log. XR cold boot is ~15–20s, so the first rejection is expected.
 */
export const WAKE_NOT_READY_LOG_AFTER_MS = 30_000

/** Maximum time allowed for establishing a TCP connection. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000

/**
 * Cap on how many bytes a single TCP response may buffer before we abort.
 * Automation frames are a handful of bytes; this guards against a misbehaving peer.
 */
export const MAX_RESPONSE_BUFFER_BYTES = 4_096

/** Reported when the version cannot be read, so HomeKit still gets a valid value. */
export const UNKNOWN_PLUGIN_VERSION = '0.0.0'

let cachedPluginVersion: string | undefined

/**
 * Installed plugin version, used for HomeKit Accessory Information.
 *
 * Resolved via `require` rather than a static `import`: `package.json` lives
 * outside the TypeScript `rootDir` (`src/`), so importing it would alter the
 * emitted `dist/` layout.
 *
 * @param log - Optional sink for the one-time warning when the lookup fails;
 *   without it a packaging fault silently reports `0.0.0` forever, which makes
 *   version-specific bug reports impossible to triage.
 */
export function readPluginVersion(log?: { warn?: (message: string) => void }): string {
  if (cachedPluginVersion !== undefined) {
    return cachedPluginVersion
  }
  try {
    const pkg = require('../package.json') as { version?: unknown }
    cachedPluginVersion = typeof pkg.version === 'string' && pkg.version.length > 0
      ? pkg.version
      : UNKNOWN_PLUGIN_VERSION
  } catch (error) {
    log?.warn?.(
      `Could not read plugin version from package.json (${describeError(error)}); `
      + `reporting ${UNKNOWN_PLUGIN_VERSION} as FirmwareRevision.`,
    )
    cachedPluginVersion = UNKNOWN_PLUGIN_VERSION
  }
  return cachedPluginVersion
}
