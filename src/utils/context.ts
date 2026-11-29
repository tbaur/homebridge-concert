/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Validation for accessory context restored from the Homebridge cache.
 */

import type { PlatformAccessory } from 'homebridge'

import { DEFAULT_CONTROL_PORT, DEFAULT_MODEL } from '../settings'
import { isAccessoryKind } from '../types'
import type { AccessoryContext } from '../types'
import { forLog, isRecord } from './validators'

/**
 * Read an accessory's context, checking every field the handlers depend on.
 *
 * `PlatformAccessory.context` is data deserialized from Homebridge's on-disk
 * cache, so it can predate the running plugin version. It is narrowed field by
 * field rather than cast: asserting the type let a cache without `zone`
 * silently fall back to zone 1, quietly pointing a zone-2 accessory at the
 * main zone.
 *
 * @throws {Error} when `kind` or `zone` is missing or malformed
 */
export function parseAccessoryContext(accessory: PlatformAccessory): AccessoryContext {
  const raw: unknown = accessory.context
  const label = forLog(accessory.displayName)

  if (!isRecord(raw)) {
    throw new Error(`${label}: accessory context is missing`)
  }
  const { kind, zone } = raw
  if (!isAccessoryKind(kind)) {
    throw new Error(`${label}: accessory context has unknown kind "${forLog(kind)}"`)
  }
  if (zone !== 1 && zone !== 2) {
    throw new Error(`${label}: accessory context has invalid zone "${forLog(zone)}"`)
  }

  return {
    kind,
    zone,
    host: typeof raw.host === 'string' ? raw.host : '',
    port: typeof raw.port === 'number' ? raw.port : DEFAULT_CONTROL_PORT,
    model: typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : DEFAULT_MODEL,
    serialNumber: typeof raw.serialNumber === 'string' ? raw.serialNumber : '',
    volume: typeof raw.volume === 'number' ? raw.volume : undefined,
    source: typeof raw.source === 'string' ? raw.source : undefined,
    adoptedLegacyUuid: raw.adoptedLegacyUuid === true,
  }
}
