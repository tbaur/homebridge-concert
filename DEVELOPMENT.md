# Development

## Architecture

```
src/
  index.ts              Entry point; registers the dynamic platform.
  settings.ts           Constants (plugin/platform names, model default, port, timeouts,
                        refresh + wake-retry windows, breaker thresholds, volume range)
                        and `readPluginVersion()`.
  platform.ts           Accessory lifecycle, multi-accessory discovery, shared polling, stale cleanup.
  concert-signals.ts    When the receiver is unreachable enough to page through PagerDuty.
  pagerduty-signals.ts  Signal-store writer, copied from homebridge-pagerduty. Do not edit it.
  types/                Plugin config + accessory context types.
  errors/               Structured, typed error hierarchy.
  api/
    protocol.ts         X/XR automation frame builders and parsers.
    sources.ts          Input/source catalog (query codes + RC5 select bytes per zone).
    client.ts           TCP client, one reused connection (injectable createConnection; zone per call).
    index.ts            Barrel exports.
  devices/
    switch-accessory.ts Base Switch: Accessory Information, cached On state, set/poll
                        race protection, single-flight polling, failure logging.
    preset-accessory.ts Base for "on when the zone matches a target" switches.
    power.ts            HomeKit Switch for power on/standby.
    volume-preset.ts    HomeKit Switch for a configured volume level.
    source-preset.ts    HomeKit Switch for a configured input/source.
    index.ts            Barrel exports.
  utils/
    validators.ts       Startup config validation, accessory resolution, resolvers.
    context.ts          Validation for accessory context restored from the Homebridge cache.
    errors.ts           Cause-preserving text for caught values (`describeError`).
    serial.ts           Stable per-accessory HomeKit SerialNumber generation/persistence.
    index.ts            Barrel exports.
config.schema.json      Homebridge UI settings form (platform config).
docs/
  README-DETAILED.md    Full options, switch behavior, logs, and troubleshooting.
  FEATURES.md           Feature checklist.
  PROTOCOL.md           Full automation protocol catalog for contributors.
```

`dist/` is **committed to git** so `npm install` from a git URL works. CI rebuilds and fails if `dist/` has drifted from `src/`, so run `npm run build` and commit the result with every source change.

## Design principles

- **Dependency-light by design.** The Homebridge plugin runtime uses Node's native `net` and pulls in no third-party runtime dependencies. `homebridge` is a dev-only dependency used for *types only* — there is no runtime `import`/`require` of it, so a CommonJS build never has to load an ESM-only host module. Anything needed at runtime (`HAPStatus`, `HapStatusError`, `Service`, `Characteristic`, `uuid`) comes from the injected `api.hap`. `npm audit --omit=dev` reports zero advisories.
- **`@types/node` tracks the top of the engines range.** It is pinned to `^26` while `engines.node` is `^22 || ^24 || ^26`, so the compiler accepts a Node 26 API. The Node 22 job in CI is what catches an API the oldest supported runtime does not have.
- **Compatibility claims are tested, not asserted.** `engines.homebridge` is `^2.0.0`, which is what the pinned devDependency type-checks and runs against. The deliberately loose `PlatformConfig` constructor parameter exists to keep that true.
- **Dev-dependency hygiene.** `overrides` pin transitive dev dependencies away from known advisories: `js-yaml` to `^4.3.1`, `brace-expansion` to `^5.0.12` (CVE-2026-102277 affects 4.x and 5.x below 5.0.12), `handlebars` to `^4.7.10`, `glob` to `^14.0.4` and `minimatch` to `^11.0.5` (both clear moderate advisories in the versions Jest pulled in), and `deepmerge` to `4.1.2` (GHSA-gcqx-w48m-w2h4 affects 4.2.0 through 4.3.1, and 4.3.1 is still the latest release). Jest's config loader is the only user of `deepmerge`. All of these are dev-only and never shipped. Use a floating minimum rather than an exact pin so a future advisory fix is picked up instead of held back. `deepmerge` is the exception: every newer 4.x release is affected, so it stays on the last unaffected version until a fix is published.
- **Pure logic is isolated** in `api/protocol.ts` and `utils/` so it is trivially unit-testable; the TCP client accepts an injectable `createConnection` for testing.
- **Strict TypeScript**, plus `noUncheckedIndexedAccess` and `noImplicitOverride`. The first matters most in `api/protocol.ts`, which indexes into byte buffers straight off the wire. Tests relax it (they index fixtures they just defined) but nothing else.
- **Type-aware linting.** `eslint.config.js` points at `tsconfig.test.json` so rules like `no-floating-promises` and `no-misused-promises` can run; `npm run lint` uses `--max-warnings 0`, so a warning is a failure rather than decoration.
- **Fail fast on bad config, but never destroy user state.** `validateConfig` runs in the platform constructor; fatal errors stop the plugin with an actionable message, non-fatal issues log a warning and fall back to defaults. It takes the raw config as `unknown`, narrows every field, and returns a `ValidatedConfig` with defaults applied, so nothing downstream reads `config.json` through a cast. Cached accessory context is narrowed the same way in `parseAccessoryContext`. Cached accessories are deliberately left registered when config is invalid — unregistering them makes HomeKit discard room assignments, scenes, and automations that the user cannot get back by fixing a typo.
- **Never crash the host.** Homebridge runs every plugin in one process, so anything that could throw into a lifecycle callback or an unhandled rejection is contained: `didFinishLaunching` is wrapped, each accessory is constructed independently, poll promises always carry a rejection handler, and sockets keep an inert `error` listener after teardown.
- **Multi-accessory first.** Platform config is a list of typed switches (`power`, `volumePreset`, …). New kinds share discovery, UUID identity, the poll loop, and the `SwitchAccessory` base.

## Reliability & performance

This plugin talks to a **LAN TCP** control port, so each request has to keep working when the receiver does not answer:

- **One control connection, resend on silence** — `ConcertClient` keeps a single TCP socket and sends every command on it. An XR-8S answers in about 130 ms, but it drops about one request in a hundred without any reply. A probe found that a resend on the same socket is answered at normal speed. So an unanswered request is written again on the same socket every `DEFAULT_REQUEST_RESEND_MS` (1s) until the 5s request timeout. Every command is a query or a discrete set, so a duplicate write is harmless. Only a socket that stays silent for the whole timeout, errors, or is closed by the peer is dropped, and the query retry dials again. Before this, each dropped request cost a 5s wait, a torn-down socket, and a new connection, and the retry on that new connection usually got no reply either.
- **Serialized TCP** — one command at a time, so a poll never has two requests in flight on that socket.
- **Bounded timeouts** — connect and request waits are capped so a stalled receiver cannot wedge Homebridge. Sets accept an overall `timeoutMs` budget that also covers post-ack verification, and every set caller supplies one.
- **Sets answer inside HAP's write window, then finish out of band.** HAP-NodeJS abandons a write handler after `Accessory.TIMEOUT_WARNING + TIMEOUT_AFTER_WARNING` (9s) and *discards* whatever the handler eventually returns, so a 60s wake retry can never be reported through the write. Each set makes one attempt bounded by `HOMEKIT_WRITE_BUDGET_MS`; if that fails only because the receiver is still waking, the write is acknowledged and `completeInBackground` finishes the job, pushing the real value to HomeKit when it lands and restoring the characteristic if it ultimately fails. Every other failure throws, because HAP stores the requested value whenever the handler returns: a handler that logs a failure and returns has told HomeKit that the write worked. Polls skip while that background work is pending. The first not-ready rejection is expected (XR cold boot is ~15–20s), so the info log is deferred 30s and only emitted if that same wake is still in flight.
- **A set is only confirmed by a frame that agrees with it.** An RC5 power or source command may be acknowledged by a following status frame, so `send` takes a `confirms` predicate: a status frame reporting the *opposite* state is discarded like any other unmatched frame, which routes the ambiguity into settle-and-verify instead of caching the inverse of reality. Checking only the answer code let a "Power = STANDBY" reply confirm a Power On. An RC5 acknowledgement must also echo the system and command bytes that were sent: a resent request can draw two replies, and the second one must not confirm the next RC5 command on the socket.
- **The last write wins.** Every HomeKit write claims a `WriteIntent` from `ConcertClient.beginWrite(kind, zone)`, and passes it to both the foreground attempt and any background confirm or wake retry. A newer write of the same kind and zone makes the older intent stale. A stale write is never sent, its resends stop (and the socket is dropped so a late reply cannot confirm the newer write), and its retry and verify loops stop with a `SupersededError`. Without this, a background confirm of an earlier tap queued behind the user's later tap and undid it: On, then Off within 2.5s, ended with the receiver On. Standby calls `supersedeWrites(['volume', 'source'], zone)` so retries that can only fail stop at once. A superseded write is not an error: the accessory logs it at debug and, when another switch replaced it, puts its own tile back.
- **Gone is not waking.** `ConnectionError.reached` says whether the receiver is known to be there, and `isReceiverWaking` is what allows a write to be acknowledged early. A receiver that lost power leaves the kept connection open, and its silence looks like a slow boot. So a write on a connection that was already open keeps `RECONNECT_RESERVE_MS` of its budget to dial again, and fails if nothing accepts. `isReceiverThere` decides by the dials, not by whether a connection is open when the write gives up. The writes of a scene end within the same millisecond, and one of them may just have dropped the connection that the others need as proof. A dial that is cut off early proves little, so unaccepted dials add up until they reach `MIN_DIAL_MS`. That is longer than a second, because a lost first packet is sent again after one, and a single lost packet must not fail a scene. A write that gets its turn late, or whose timer runs late, would leave the dial less than that. So the dial then runs on past the write's budget, and a write that waits behind it waits for it too (`undecidedDialMs`). HAP still has its answer within about four seconds. A write that could not be delivered while the zone boots still counts as waking when `isBooting` knows of a power-on that the receiver took, and a second power-on that fails does not erase the first. That ends when a power query answers On: a zone that has come up and then accepts no connection has lost power. A power command answered with `0x85` is checked against the power state before it fails, because a zone that is on and still booting may refuse a repeated Power On. When the power query is refused too, nothing is known, and the background confirm sends the command again every `WAKE_RETRY_INTERVAL_MS`. It does that only after a refusal. A command that met silence may have been taken, and sending On again half a minute later would undo someone's Off on the remote.
- **A write goes before a query.** Queries have no deadline, and one that waits on a dead connection holds the TCP lock for the whole request timeout, which is longer than a HomeKit write may take. HomeKit reads start queries, so opening the Home app and tapping a switch runs straight into that. `waitForTurn` therefore cuts the query in flight short when only `RECONNECT_RESERVE_MS` of the write is left. The query is retried behind the write, and the attempt that was cut short does not count, because the same queries confirm a power command. A set is never cut short.
- **Standby is not waking either.** A zone in standby and a zone that is booting both answer `0x85`. After that answer a preset calls `isInStandby`, which reads the power state again, because the last poll may be older than someone's use of the remote. Only an answer counts. A receiver that says nothing, or refuses the power query as well, may be booting after someone used the remote, so the preset keeps trying. If the zone is in standby and no HomeKit power-on of the last `WAKE_RETRY_TIMEOUT_MS` is waking it, the write throws. The power-on is recorded before its command is sent, so a scene that writes power and a preset together works in either order. The record ends early when a power query answers On and a later one answers standby, because then someone used the remote. A standby answer before the first On proves nothing: the zone may not have caught up with the command.
- **Reads report a write that is still finishing.** While a background set runs, `handleGetOn` returns the value HomeKit was told it set. Returning the old value flipped the tile back, and a Shortcut step such as "If Power is Off" acted on it.
- **Polling cadence** — default 90s, configurable; values below 5s fall back to the 90s default and values above 86400s are clamped (which prevents Node's `setInterval` overflow-to-1ms behavior). The shared timer refreshes power handlers first and awaits them, then refreshes the presets together. Overlapping ticks coalesce onto the in-flight walk so a slow standby timeout cannot stack polls.
- **Preset fan-in** — presets refresh concurrently precisely so the client's per-zone in-flight coalescing can collapse them; refreshing them one at a time would cost one TCP round trip per preset for the same value.
- **Standby means Off, not unknown** — when the client last observed the zone in standby, volume-preset and source-preset polls skip the query *and* report Off. A preset asserts "the zone is at this level / on this input", which cannot hold for a receiver that is off; skipping without correcting the value left the switch stuck On for as long as standby lasted. The standby check is deliberately `=== false`, not "not on", so an unknown power state still polls. A zone with presets but no power switch gets a power read on every walk (`checkPower` in the platform), because without it the power state was never observed there: standby queries came back `0x85`, warned on every poll, and ended at No Response.
- **Sets invalidate their siblings** — a successful set calls `platform.requestRefresh()`. Only one volume level or input can be active, so the other presets on that zone are wrong the moment one succeeds, and a preset set implies the receiver is awake, so the power switch may be wrong too. Without this they stayed wrong until the next poll tick.
- **Look again when someone is looking.** `refreshOnRead` runs on every HomeKit read, and at most once per `READ_REFRESH_GAP_MS`, because the Home app reads every switch at once and a home hub reads now and then. The read answers from the cache and never waits for the walk. A read that comes sooner than that gap is not dropped: the last walk may be from before the change that made someone look. All such reads share one timer, which starts one walk when the gap is over. Any other walk clears it, and it does not dial a receiver that is known not to answer (`isAnswering`). It uses the `post-set` reason, so a failure does not count toward No Response, and does not open or lengthen the unreachable backoff.
- **An announced frame is a hint, not a reading.** A state frame that nobody asked for can be a change made with the remote, or a late answer to a request that was resent. `onAnnounced` fires only when its data differs from the last frame for that setting, and the platform then reads the receiver rather than trusting the frame.
- **Refresh reason drives log severity** — a refresh carries a `RefreshReason`. A scheduled `poll` failure is real news: it warns once, then demotes to debug, and after `POLL_FAILURES_BEFORE_UNKNOWN` it drops to No Response. A `post-set` failure is expected — the XR rejects reads for ~20s after waking — so it logs at debug only and does not count toward the failure streak. A poll that comes due during such a walk joins it, and the walk then counts as that poll, including what failed before it came (`countAsPoll`). Otherwise someone who keeps the Home app open in an outage would keep every switch at its old state. Without the distinction, every power-on produced two spurious warnings about a receiver that was merely still waking.
- **Every On is sent.** A switch that already reads On may be out of date: someone turned the knob after the last poll, or another preset was tapped and the re-read has not finished. Dropping the write would report a success and do nothing. The commands are absolute, so a repeat is harmless, and writes that overlap still share one command through `setInFlight`.
- **Off takes back only its own On.** A preset Off sends nothing, but it stops an On of the same switch that is still retrying. It must not touch another preset's write: a scene that turns one preset On usually writes Off to the others, and presets of one kind share one newest write per zone.
- **Unreachable backoff** — after `QUERY_BREAKER_FAILURE_THRESHOLD` consecutive transport failures the client stops dialing for a growing cool-off, so an unplugged receiver cannot consume most of every poll interval in connect timeouts. The cool-off doubles once per *opening*, not once per failed query: one sweep issues a query per command type, so counting per query advanced the backoff several steps at a time and pushed recovery minutes past the point the receiver came back. Only scheduled polls open it or lengthen it. When HomeKit reads counted too, they used up the dials between the pauses, every poll found polling paused, and `receiver-offline` could page more than 20 minutes late. Those reads have a second breaker, which every failure counts toward, because a receiver that accepts connections and says nothing would otherwise get hundreds of them an hour. Sets bypass the breaker (a HomeKit action is deliberate and must always be attempted). Any reply closes it, including a rejected command: a `ProtocolError` proves the receiver is reachable.
- **A refused connection is not a waking receiver.** `isReceiverNotReadyError` treats `ECONNREFUSED`/`ENOTFOUND`/`EHOSTUNREACH`/`ENETUNREACH`/`EAI_AGAIN` as permanent, so a set against an absent host fails promptly instead of re-dialing for the full wake window. A waking receiver accepts the connection and then stalls or answers `0x85`, which is what the retry loop is for.
- **Cached power state expires.** `getLastPowerState` returns `undefined` past `POWER_STATE_TTL_MS`. Presets skip their own query when the zone was last seen in standby, so without an expiry a receiver unplugged while in standby would let them re-confirm Off forever and never report a fault.
- **Retry sleeps sit outside the TCP lock.** `withQueryRetry` wraps `withExclusive`, not the reverse, so the delay between attempts does not block a HomeKit write the user just made.
- **Set/poll isolation** — HomeKit sets own a `setGeneration`; a poll that started before a set is discarded so plugin-driven changes log cleanly. Overlapping poll ticks share one in-flight request per accessory (single-flight).
- **Query retry** — a power, volume, or source query whose socket timed out or closed is retried once, on a new connection, after a short delay before the poll is marked failed.
- **Verification off the lock** — after a missing set ack the client re-queries state, but each query re-acquires the TCP lock on its own so the settle pauses do not block polls or other writes.
- **Wake-aware volume / source set** — `setVolumeWhenReady` and `setSourceWhenReady` retry every 2s for up to 60s on connection errors and answer `0x85` (invalid in current state), so Shortcuts can set a volume preset or select an input after power-on without a fixed Wait. The “device is not ready” info log is deferred 30s (normal XR wake is ~20s). Polls are skipped while that set is in flight. The loop checks its `WriteIntent` before every attempt, so a newer preset of the same kind stops it.
- **Quiet poll failures** — the first consecutive failure logs at warn; repeats demote to debug until a successful poll recovers. Failed polls keep the last known On value (no Off flip → fake “(external)” On on recover).
- **Unknown is not Off** — a switch reports `SERVICE_COMMUNICATION_FAILURE` (HomeKit “No Response”) until a query or set has revealed real state, and returns to that after `POLL_FAILURES_BEFORE_UNKNOWN` consecutive failures, so an automation cannot act on an invented or long-stale value. Short failure streaks keep the last known value so a single timeout does not make the switch flicker.
- **HAP write-back ordering** — HAP assigns the *written* value to a characteristic after the set handler resolves, so a value pushed before that is overwritten. `restoreCharacteristic` defers to the next macrotask. It pushes the last value that was read. When nothing has been read it pushes `valueBeforeSet`, what HAP held before the write, and then an error status, because `isOn` starts out false and keeps its old value through an outage. The error alone is not enough: HAP keeps the written value and sends no event for an error, so an open Home app would go on showing a write that failed. A preset Off throws in that state instead of turning a switch that reads No Response into a plain Off.
- **Clean shutdown** — `shutdown` clears the poll timer and calls `ConcertClient.close()`, which wakes pending retry sleeps and fails in-flight requests instead of letting them run out their timeouts. Retry sleeps are `unref`'d so they never hold the process open. Those failures are `ClientClosedError`, a `ConnectionError` subclass that accessories log at debug rather than as a failed set, and that is never treated as a receiver that is still waking.

### Accessory identity and renaming

An accessory's UUID is derived from its identity key alone (`z1:power`, `z1:vol:57`, `z1:src:cd`) — deliberately **not** the receiver's address. Seeding it with `host:port` meant a DHCP lease change produced entirely new accessories and `removeStaleAccessories` unregistered the old ones, costing the user every room assignment, scene, and automation for a receiver that had merely moved. Host and port stay in the accessory context for diagnostics, which is what makes the "receiver address changed" breadcrumb reachable.

`pairWithCached` maps each configured entry to the cached accessory it should reuse: exact UUID matches are claimed first, then anything left over is matched on the identity recorded in its context. That second pass is the migration for the UUID change — an accessory cached under the old address-based scheme is *adopted* rather than replaced, so upgrading costs the user nothing. Pairing runs before `removeStaleAccessories`, because an adopted accessory keeps its original UUID and must count as one to keep. Identity matching compares the preset target too, so two volume presets on one zone can never adopt each other's accessory.

A HAP accessory UUID is immutable, so adoption is permanent rather than a one-time conversion: an adopted accessory keeps its legacy UUID and takes the identity-matching path on every launch. `adoptedLegacyUuid` is persisted into the context so the notice is logged at info once and at debug thereafter — otherwise every restart announces an upgrade that already happened.

Changing a preset's value still produces a different accessory, because the value *is* the identity. Renaming is handled separately and in place: `applyAccessoryDisplayName` calls `updateDisplayName`, because assigning `displayName` alone is not persisted across a cache restore.

### No handler means No Response

An accessory with no attached handler is not inert: HAP's `Characteristic.handleGetRequest` falls through to the value deserialized from its cache, so the switch would serve a stale state an automation could act on. `markAccessoryUnavailable` attaches `onGet`/`onSet` that throw `SERVICE_COMMUNICATION_FAILURE` instead, which is what actually produces "No Response". It is used when config is invalid, when a single accessory fails to construct, and for every accessory when setup fails before the handlers are attached.

### Retry cadence

Retries are deliberately fixed-interval rather than exponentially backed off. The wake retry polls a single receiver every 2s specifically to notice readiness promptly; growing the interval would make a Shortcut wait longer than necessary, and there is no herd to protect against. Escalating backoff lives where it actually helps — the query circuit breaker, which doubles its cool-off while the receiver stays unreachable.

## Testing

- Unit tests live in `tests/unit/` and inject fakes (no real network). Platform and device accessories are unit-tested with a mocked Homebridge/HAP surface; the TCP client uses a fake socket.
- Tests compile under the production strict TypeScript settings (`tsconfig.test.json` extends `tsconfig.json`), relaxing only `noUnusedLocals`, `noUnusedParameters`, and `noUncheckedIndexedAccess`. Run `npx tsc --noEmit -p tsconfig.test.json` to type-check both trees together; note that the config restates `exclude`, because the inherited one excludes `tests` and would otherwise cancel its own `include`.
- Coverage threshold is 80% across statements, branches, functions, and lines. Excluded: declaration files and the three pure barrel files (`api/`, `devices/`, `utils/`). `types/index.ts` and `settings.ts` are measured, because they hold `isAccessoryKind` and `readPluginVersion`. The barrels are listed individually rather than globbed, because `!src/**/index.ts` also silently excluded `src/index.ts` (the plugin entry point) and `src/errors/index.ts`.
- **Fakes must model the real object, or they hide the path they cover.** The client detaches only the listeners it added (`socket.off(...)`) and leaves an inert `error` listener behind, so the socket fake must be a plain `EventEmitter` that does not intercept `off()` or `emit()`. The same trap has bitten the HAP fakes twice: a `PlatformAccessory` double missing `on()` made every cached-restore test silently exercise the *failure* path instead, and it passed. When a fixture stands in for a real object, assert that the happy path was actually reached — e.g. `expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('Skipping accessory'))`.
- `tests/unit/fake-hap.ts` stores the requested value when a write handler returns, and leaves it alone when the handler throws, as HAP does. Write through `onChar.write` and check `state.value` and `state.events`, so a handler that forgets to refuse a write fails its test. `tests/unit/fake-receiver.ts` is a receiver behind a fake socket that can lose power, restart without closing the connection, go silent, refuse power commands, or still be booting. For a race between two writes, force the order with budgets one millisecond apart and `acceptMs`, rather than relying on real timers.
- Client doubles in accessory tests spread `writeIntentStubs()` from `tests/unit/fake-client.ts`, whose intents always stay current. Tests about supersession use a real `ConcertClient` with a fake socket instead, so the ordering under test is the real one.

Requires **Node.js 22, 24, or 26** and **Homebridge 2.x**, matching the `engines` range in `package.json`. CI runs this suite on Node 22, 24, and 26.

```bash
npm install
npm run build                         # compile TypeScript to dist/ (commit the result)
npm run lint                          # eslint, warnings are failures
npx tsc --noEmit -p tsconfig.test.json # type-check src + tests together
npm test                              # jest with coverage (NODE_ENV=test)
```

`npm install` does not build: there is no `prepare` script, because it would rewrite the committed `dist/` on every install and dirty the working tree. Run `npm run build` yourself and commit the result. Publishing is still safe: a release rebuilds from a clean `dist/` and fails if the result differs from the committed one.

## Run it in Homebridge

Unit tests never open a socket. To try a build on a receiver, install this checkout and restart Homebridge with debug logging.

```bash
npm run build
npm install -g .
homebridge -D
```

`npm install -g .` updates the npm prefix of the shell you run it in. If Homebridge was installed with a different npm, run the install with that one, then restart Homebridge with debug logging.

Start with a power switch. A volume preset On jumps to that step from any current level, so the first hardware check should be power, then a level you already use.

Debug logs include the automation frames. They contain no secrets. When you add a command, confirm the query response before you ship a set. [docs/PROTOCOL.md](docs/PROTOCOL.md) is the catalog, and factory defaults (`0x05`) and PIN save/restore (`0x06`) stay out of HomeKit.

## Adding new capabilities

Do not edit `src/pagerduty-signals.ts`. It is a copy of the homebridge-pagerduty writer. Replace it by copying a newer version from that plugin's `docs/SIGNALS-AGENT.md`.

1. Read [docs/PROTOCOL.md](docs/PROTOCOL.md) for the command catalog, RC5 codes, and verification notes. Try the query on a receiver before shipping a set. See [Run it in Homebridge](#run-it-in-homebridge).
2. Add frame builders in `src/api/protocol.ts` (and parse response data as needed).
3. Expose methods on `ConcertClient` in `src/api/client.ts` (pass `zone` per call).
4. Add a device handler under `src/devices/`, extending `SwitchAccessory` (or `PresetSwitchAccessory` for "on when the zone matches a target" behavior) so it inherits state caching, race protection, and failure logging.
5. Extend `accessories[].type` in `config.schema.json`, `ConcertAccessoryConfig`, and `validateConfig` / `resolveAccessories`. When an out-of-range value is fatal, give a number `minimum`/`maximum` and a string `maxLength`, so the Homebridge UI cannot save a config the plugin refuses to start with.
6. Wire construction in `platform.ts` (`createHandler` + UUID identity), adding the handler to `powerHandlers` or `presetHandlers` as appropriate.
7. Add unit tests for protocol helpers, client, accessory path, and config validation.
8. Update PROTOCOL.md mapping/status and FEATURES.md.
9. Run `npm run build` and commit the `dist/` changes.
