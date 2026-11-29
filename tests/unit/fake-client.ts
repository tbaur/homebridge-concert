/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Shared pieces for ConcertClient doubles in accessory tests.
 */

import type { WriteIntent, WriteKind } from '../../src/api'

/**
 * The write-intent methods every accessory calls before a set.
 *
 * Each intent stays current, so a test that is not about supersession behaves
 * as it did before intents existed. Tests that are about it use the real client.
 */
export function writeIntentStubs(): {
  beginWrite: jest.Mock<WriteIntent, [WriteKind, number?]>
  supersedeWrites: jest.Mock<void, [readonly WriteKind[], number?]>
} {
  return {
    beginWrite: jest.fn((kind: WriteKind, zone = 1) => ({ kind, zone, isCurrent: () => true })),
    supersedeWrites: jest.fn(),
  }
}
