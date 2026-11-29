"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Validation for accessory context restored from the Homebridge cache.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseAccessoryContext = parseAccessoryContext;
const settings_1 = require("../settings");
const types_1 = require("../types");
const validators_1 = require("./validators");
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
function parseAccessoryContext(accessory) {
    const raw = accessory.context;
    const label = (0, validators_1.forLog)(accessory.displayName);
    if (!(0, validators_1.isRecord)(raw)) {
        throw new Error(`${label}: accessory context is missing`);
    }
    const { kind, zone } = raw;
    if (!(0, types_1.isAccessoryKind)(kind)) {
        throw new Error(`${label}: accessory context has unknown kind "${(0, validators_1.forLog)(kind)}"`);
    }
    if (zone !== 1 && zone !== 2) {
        throw new Error(`${label}: accessory context has invalid zone "${(0, validators_1.forLog)(zone)}"`);
    }
    return {
        kind,
        zone,
        host: typeof raw.host === 'string' ? raw.host : '',
        port: typeof raw.port === 'number' ? raw.port : settings_1.DEFAULT_CONTROL_PORT,
        model: typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : settings_1.DEFAULT_MODEL,
        serialNumber: typeof raw.serialNumber === 'string' ? raw.serialNumber : '',
        volume: typeof raw.volume === 'number' ? raw.volume : undefined,
        source: typeof raw.source === 'string' ? raw.source : undefined,
        adoptedLegacyUuid: raw.adoptedLegacyUuid === true,
    };
}
//# sourceMappingURL=context.js.map