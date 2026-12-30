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

`dist/` is **committed to git**, so `npm install` works from a git URL. CI rebuilds it, and fails if it doesn't match `src/`. So run `npm run build` and commit the result with every source change.

## Design principles

- **Dependency-light by design.** The plugin uses Node's own `net` and has no third-party runtime dependencies. `homebridge` is a development dependency, and it's there *only for its types*. Nothing uses `import` or `require` to load it at runtime, so a CommonJS build never has to load an ESM-only host module. Anything the plugin needs at runtime (`HAPStatus`, `HapStatusError`, `Service`, `Characteristic`, `uuid`) comes from the `api.hap` that Homebridge passes in. `npm audit --omit=dev` reports zero advisories.
- **`@types/node` tracks the top of the engines range.** It's pinned to `^26` while `engines.node` is `^22 || ^24 || ^26`, so the compiler accepts an API that only Node 26 has. The Node 22 job in CI is what catches an API that the oldest supported Node doesn't have.
- **The compiler checks the plugin against Homebridge's own types.** `engines.homebridge` is `^2.0.0`, and the devDependency that we type-check against is one version in that range. The constructor takes the loose `PlatformConfig` type on purpose, because a narrower one doesn't fit the type that Homebridge expects.
- **Dev-dependency hygiene.** `overrides` keeps indirect development dependencies away from versions with known advisories. They're all for development only, and they never ship.
  - `js-yaml` is set to `^4.3.1`, and `handlebars` to `^4.7.10`.
  - `brace-expansion` is set to `^5.0.12`, because CVE-2026-102277 affects 4.x, and 5.x below 5.0.12.
  - `glob` is set to `^14.0.6` and `minimatch` to `^11.0.10`, because the versions that Jest brought in have moderate advisories.
  - `deepmerge` is set to `4.1.2`, because GHSA-gcqx-w48m-w2h4 affects 4.2.0 through 4.3.1, and 4.3.1 is still the latest release. Only Jest's config loader uses it.

  Use a floating minimum instead of an exact version, so that you get a future fix and don't hold it back. `deepmerge` is the exception. Every newer 4.x release is affected, so it stays on the last version that isn't, until a fix comes out.
- **Pure logic is separate,** in `api/protocol.ts` and `utils/`, so it's easy to unit-test. The TCP client accepts a `createConnection` from outside, for the tests.
- **Strict TypeScript**, plus `noUncheckedIndexedAccess` and `noImplicitOverride`. The first one matters most in `api/protocol.ts`, which reads bytes by index from buffers that come straight from the network. Only the tests turn it off, because they index fixtures that they just defined.
- **Type-aware linting.** `eslint.config.js` points at `tsconfig.test.json`, so that rules like `no-floating-promises` and `no-misused-promises` can run. `npm run lint` uses `--max-warnings 0`, so a warning is a failure.
- **Fail fast on bad config, but never destroy user state.** `validateConfig` runs in the platform constructor. A fatal error stops the plugin, with a message that says what to fix. Anything less serious logs a warning and falls back to a default. `validateConfig` takes the raw config as `unknown`, narrows every field, and returns a `ValidatedConfig` with the defaults filled in, so nothing after it reads `config.json` through a cast. `parseAccessoryContext` narrows the cached accessory context in the same way.

  When the config is invalid, the cached accessories stay registered on purpose. If the plugin unregistered them, HomeKit would throw away their rooms, scenes, and automations, and the user can't get those back by fixing a typo.
- **Never crash the host.** Homebridge runs every plugin in one process, so nothing may throw into a lifecycle callback or end up as an unhandled rejection. `didFinishLaunching` is wrapped, each accessory is built separately, every poll promise has a rejection handler, and a socket keeps a harmless `error` listener after it's torn down.
- **Multi-accessory first.** The platform config is a list of typed switches (`power`, `volumePreset`, …). A new kind uses the same discovery, UUID identity, poll loop, and `SwitchAccessory` base.

## Reliability & performance

This plugin talks to a **LAN TCP** control port, so every request has to cope with a receiver that doesn't answer:

- **One control connection, resend on silence.** `ConcertClient` keeps a single TCP socket open and sends every command on it. An XR-8S answers in about 130 ms, but it drops about one request in a hundred without any reply. We probed a receiver and found that it answers at normal speed when the request is sent again on the same socket. So the client writes an unanswered request again on the same socket every `DEFAULT_REQUEST_RESEND_MS` (1s), until the 5s request timeout. Every command is a query or a discrete set, so writing it twice does no harm.

  The client drops a socket that stays silent for the whole timeout, has an error, or is closed by the receiver, and the query retry then connects again. Before this, each dropped request cost a 5s wait, a closed socket, and a new connection, and the retry on that new connection usually got no reply either.
- **Serialized TCP.** The client sends one command at a time, so a poll never has two requests in flight on that socket.
- **Bounded timeouts.** The client only waits a limited time for a connection or a reply, so a receiver that hangs can't block Homebridge. A set accepts a `timeoutMs` budget for the whole operation, including the check that follows when no acknowledgement comes, and every caller of a set passes one.
- **Sets answer inside HAP's write window, then finish out of band.** HAP-NodeJS gives up on a write handler after `Accessory.TIMEOUT_WARNING + TIMEOUT_AFTER_WARNING` (9s), and *throws away* whatever the handler returns after that. So the write itself can never report how a 60s wake retry ended. Instead, each set makes one attempt, limited by `HOMEKIT_WRITE_BUDGET_MS`. If that fails only because the receiver is still waking, the plugin acknowledges the write and `completeInBackground` finishes the job. It pushes the real value to HomeKit when the set succeeds, and restores the characteristic if the set fails in the end.

  Every other failure throws, because HAP stores the requested value whenever the handler returns. A handler that logs a failure and returns has told HomeKit that the write worked. Polls skip the switch while that background work is pending. The first not-ready rejection is expected (an XR cold boot takes ~15–20s), so the info log waits 30s, and the plugin only writes it if that same wake is still going on.
- **A set is only confirmed by a frame that agrees with it.** The receiver may acknowledge an RC5 power or source command with a status frame that follows it, so `send` takes a `confirms` predicate. If a status frame reports the *opposite* state, `send` ignores it, like any other frame that doesn't match. The set then goes on to settle and verify, and doesn't cache the opposite of what's true. When the code checked nothing but the answer code, a "Power = STANDBY" reply could confirm a Power On.

  An RC5 acknowledgement must also echo the system and command bytes that were sent. A request that was sent again can get two replies, and the second one must not confirm the next RC5 command on the socket.
- **The last write wins.** Every HomeKit write gets a `WriteIntent` from `ConcertClient.beginWrite(kind, zone)`, and passes it to the first attempt and to any background confirm or wake retry. A newer write of the same kind and zone makes the older intent stale. The client never sends a stale write. If it was already resending one, it stops, and drops the socket so that a late reply can't confirm the newer write. The retry and verify loops of a stale write stop with a `SupersededError`.

  Without this, the background confirm of an earlier tap waited in the queue behind the user's later tap, and then undid it: On, then Off within 2.5s, ended with the receiver On. Standby calls `supersedeWrites(['volume', 'source'], zone)`, so that retries that can only fail stop at once. A superseded write isn't an error. The accessory logs it at debug and, when another switch replaced it, puts its own tile back.
- **Gone isn't waking.** `ConnectionError.reached` says whether the receiver is known to be there, and `isReceiverWaking` decides whether a write may be acknowledged early. A receiver that lost power leaves the kept connection open, and its silence looks like a slow boot. So a write on a connection that was already open keeps `RECONNECT_RESERVE_MS` of its budget to dial again, and fails if nothing accepts.

  `isReceiverThere` goes by the dials, and not by whether a connection is open when the write gives up. The writes of a scene end within the same millisecond, and one of them may just have dropped the connection that the others need as proof.

  A dial that's cut off early proves little, so dials that nothing accepted add up until they reach `MIN_DIAL_MS`. That's longer than a second, because a lost first packet is sent again after one second, and a single lost packet must not fail a scene. A write that gets its turn late, or whose timer runs late, would leave the dial less time than that. So the dial then runs on past the write's budget, and a write that waits behind it waits for it too (`undecidedDialMs`). HAP still gets its answer within about four seconds.

  If a write couldn't be delivered while the zone boots, it still counts as waking when `isBooting` knows of a power-on that the receiver took. A second power-on that fails doesn't erase the first. This ends when a power query answers On, because a zone that has come up and then accepts no connection has lost power.

  When a power command is answered with `0x85`, the client checks the power state before the command fails, because a zone that's on and still booting may refuse a second Power On. When the power query is refused too, nothing is known, and the background confirm sends the command again every `WAKE_RETRY_INTERVAL_MS`. It only does that after a refusal. If a command got no answer, the receiver may have taken it, and sending On again half a minute later would undo someone's Off on the remote.
- **A write goes before a query.** Queries have no deadline. A query that waits on a dead connection holds the TCP lock for the whole request timeout, and that's longer than a HomeKit write may take. HomeKit reads start queries, so you run straight into this when you open the Home app and tap a switch. That's why `waitForTurn` cuts off the query in flight when the write has only `RECONNECT_RESERVE_MS` left. The query is retried behind the write. The attempt that was cut off doesn't count, because the same queries confirm a power command. A set is never cut off.
- **Standby isn't waking either.** A zone in standby and a zone that's booting both answer `0x85`. After that answer, a preset calls `isInStandby`, which reads the power state again, because someone may have used the remote since the last poll. Only an answer counts. If the receiver says nothing, or refuses the power query as well, it may be booting because someone used the remote, so the preset keeps trying.

  If the zone is in standby, and no HomeKit power-on from the last `WAKE_RETRY_TIMEOUT_MS` is waking it, the write throws. The client records a power-on before it sends the command, so a scene that writes power and a preset together works in either order. The record ends early when a power query answers On and a later one answers standby, because then someone used the remote. A standby answer before the first On proves nothing, because the zone may not have caught up with the command.
- **Reads report a write that's still finishing.** While a background set runs, `handleGetOn` returns the value that HomeKit was told it set. When it returned the old value, the tile flipped back, and a Shortcut step such as "If Power is Off" acted on it.
- **Polling cadence.** The plugin polls every 90s by default, and you can change that. Values below 5s fall back to the 90s default. Values above 86400s are clamped, because a delay that's too long for Node's `setInterval` turns into 1ms. The shared timer refreshes the power handlers first and waits for them, and then refreshes the presets together. If the timer fires while a walk is still running, it joins that walk and doesn't start another, so a slow standby timeout can't stack up polls.
- **Preset fan-in.** Presets refresh at the same time on purpose, so that the client can turn their queries for one zone into a single one. If they refreshed one after another, each preset would cost a TCP round trip for the same value.
- **Standby means Off, not unknown.** When the client last saw the zone in standby, the volume-preset and source-preset polls skip the query *and* report Off. A preset says "the zone is at this level" or "on this input", and that can't be true for a receiver that's off. When the poll only skipped the query, the switch stayed On for as long as standby lasted. The standby check is `=== false` on purpose, not "not on", so an unknown power state still polls.

  A zone with presets but no power switch gets a power read on every walk (`checkPower` in the platform). Without it, nothing read the power state there. Queries in standby came back with `0x85`, logged a warning on every poll, and ended at No Response.
- **Sets invalidate their siblings.** A successful set calls `platform.requestRefresh()`. Only one volume level or input can be active, so when one preset succeeds, the others on that zone are wrong from that moment. A preset set also means that the receiver is awake, so the power switch may be wrong too. Without this, they stayed wrong until the next poll.
- **Look again when someone is looking.** `refreshOnRead` runs on every HomeKit read, but starts a walk at most once per `READ_REFRESH_GAP_MS`, because the Home app reads every switch at once and a home hub reads now and then. The read answers from the cache and never waits for the walk.

  A read that comes sooner than that gap isn't dropped, because the last walk may be from before the change that made someone look. All of these reads share one timer, which starts one walk when the gap is over. Any other walk clears the timer, and the timer doesn't dial a receiver that's known not to answer (`isAnswering`). The walk uses the `post-set` reason, so a failure doesn't count toward No Response, and doesn't start the unreachable backoff or make it longer.
- **An announced frame is a hint, not a reading.** A state frame that nobody asked for can be a change made with the remote, or a late answer to a request that was sent again. `onAnnounced` only fires when the data differs from the last frame for that setting. The platform then reads the receiver, because it can't trust the frame.
- **Refresh reason drives log severity.** Every refresh has a `RefreshReason`. When a scheduled `poll` fails, that's real news. It warns once and then goes to debug, and after `POLL_FAILURES_BEFORE_UNKNOWN` the switch drops to No Response. A `post-set` failure is expected, because the XR rejects reads for ~20s after it wakes, so it only logs at debug and doesn't count toward the failure streak. When the plugin didn't tell the two apart, every power-on logged two warnings about a receiver that was only still waking.

  If a poll comes due during a `post-set` walk, it joins that walk, and the walk then counts as the poll, including what failed before the poll came (`countAsPoll`). Otherwise, someone who keeps the Home app open in an outage would keep every switch at its old state.
- **Every On is sent.** A switch that already says On may be out of date. Someone may have turned the knob after the last poll, or tapped another preset whose re-read isn't finished yet. If the plugin dropped the write, it would report a success and do nothing. The commands are absolute, so a repeat does no harm, and writes that overlap still share one command through `setInFlight`.
- **Off takes back only its own On.** A preset Off sends nothing, but it stops an On of the same switch that's still retrying. It must not touch another preset's write. A scene that turns one preset On usually writes Off to the others, and presets of one kind share one newest write per zone.
- **Unreachable backoff.** After `QUERY_BREAKER_FAILURE_THRESHOLD` transport failures in a row, the client stops dialing for a while, and for longer each time. That way, an unplugged receiver can't use up most of every poll interval with connect timeouts. The pause doubles each time the breaker *opens*, not each time a query fails. One sweep sends a query per command type, so when every query counted, the backoff moved several steps at a time, and polling started again minutes after the receiver was back.

  Only scheduled polls open the breaker or make its pause longer. When HomeKit reads counted too, they used up the dials between the pauses, every poll found polling paused, and `receiver-offline` could page more than 20 minutes late. Those reads have a second breaker, and every failure counts toward it. Otherwise, a receiver that accepts connections and says nothing would get hundreds of them an hour.

  Sets bypass the breaker, because a HomeKit action is deliberate and the plugin must always try it. Any reply closes the breaker, including a rejected command, because a `ProtocolError` proves that the receiver can be reached.
- **A refused connection isn't a waking receiver.** `isReceiverNotReadyError` treats `ECONNREFUSED`/`ENOTFOUND`/`EHOSTUNREACH`/`ENETUNREACH`/`EAI_AGAIN` as permanent, so a set to a host that isn't there fails promptly, and doesn't dial again for the whole wake window. A waking receiver accepts the connection, and then stalls or answers `0x85`. That's what the retry loop is for.
- **Cached power state expires.** `getLastPowerState` returns `undefined` once the reading is older than `POWER_STATE_TTL_MS`. Presets skip their own query when the zone was last seen in standby. Without an expiry, if someone unplugged a receiver in standby, the presets would keep saying Off forever and never report a fault.
- **Retry sleeps sit outside the TCP lock.** `withQueryRetry` wraps `withExclusive`, not the reverse, so the pause between attempts doesn't block a HomeKit write that the user just made.
- **Set/poll isolation.** Every HomeKit set raises `setGeneration`, and the plugin throws away the result of a poll that started before a set. That way, the log doesn't call a change "(external)" when the plugin made it. Polls that overlap share one request per accessory (single-flight).
- **Query retry.** If the socket times out or closes during a power, volume, or source query, the client waits a moment and tries once more on a new connection. Only then does the poll count as failed.
- **Verification off the lock.** When a set gets no acknowledgement, the client queries the state again. Each of those queries takes the TCP lock on its own, so the settle pauses don't block polls or other writes.
- **Wake-aware volume / source set.** `setVolumeWhenReady` and `setSourceWhenReady` retry every 2s for up to 60s on connection errors and on answer `0x85` (invalid in current state), so a Shortcut can set a volume preset or select an input after power-on without a fixed Wait. The "receiver is not ready" info log waits 30s (a normal XR wake takes ~20s). Polls skip the switch while that set is in flight. The loop checks its `WriteIntent` before every attempt, so a newer preset of the same kind stops it.
- **Quiet poll failures.** The first failure in a streak logs at warn. After that, failures log at debug, with another warning every hour, until a poll succeeds. A failed poll keeps the last known On value. If it flipped the switch to Off, the next good poll would log an On that says "(external)", although nobody touched the receiver.
- **Unknown isn't Off.** A switch reports `SERVICE_COMMUNICATION_FAILURE` ("No Response" in HomeKit) until a query or a set has shown the real state, and again after `POLL_FAILURES_BEFORE_UNKNOWN` failures in a row. That way, an automation can't act on a value that's invented or long out of date. After fewer failures, the switch keeps the last known value, so a single timeout doesn't make it flicker.
- **HAP write-back ordering.** HAP assigns the *written* value to a characteristic after the set handler resolves, so it overwrites any value that was pushed before that. That's why `restoreCharacteristic` waits for the next macrotask. It pushes the last value that was read. When nothing has been read, it pushes `valueBeforeSet`, which is what HAP held before the write, and then an error status, because `isOn` starts out false and keeps its old value through an outage.

  The error alone isn't enough. HAP keeps the written value and sends no event for an error, so an open Home app would go on showing a write that failed. In that state, a preset Off throws, so that a switch that says No Response doesn't turn into a plain Off.
- **Clean shutdown.** On `shutdown`, the plugin clears the poll timer and calls `ConcertClient.close()`. That wakes any retry sleeps and fails the requests in flight, so they don't have to run out their timeouts. Retry sleeps are `unref`'d, so they never keep the process open. Those failures are `ClientClosedError`, a `ConnectionError` subclass. Accessories log it at debug and not as a failed set, and never treat it as a receiver that's still waking.

### Accessory identity and renaming

An accessory's UUID comes from its identity key alone (`z1:power`, `z1:vol:57`, `z1:src:cd`), and on purpose **not** from the receiver's address. When the UUID included `host:port`, a new DHCP lease created entirely new accessories, and `removeStaleAccessories` unregistered the old ones. The user lost every room, scene, and automation just because the receiver had a new address. Host and port stay in the accessory context for diagnostics, and that's how the plugin can log "receiver address changed".

`pairWithCached` finds the cached accessory that each configured entry should reuse. It claims exact UUID matches first, and then matches anything left over by the identity in its context. That second pass is there because of the UUID change. The plugin *adopts* an accessory that was cached with the old address-based UUID and doesn't replace it, so an upgrade costs the user nothing.

Pairing runs before `removeStaleAccessories`, because an adopted accessory keeps its original UUID and must count as one to keep. The identity includes the preset target too, so two volume presets on one zone can never adopt each other's accessory.

The UUID of a HAP accessory can't change, so adoption is permanent. An adopted accessory keeps its old UUID, and the plugin matches it by identity on every launch. It saves `adoptedLegacyUuid` in the context, so that the notice is logged at info once and at debug after that. Otherwise, every restart would announce an upgrade that already happened.

If you change a preset's value, you still get a different accessory, because the value *is* part of the identity. Renaming is separate and happens in place. `applyAccessoryDisplayName` calls `updateDisplayName`, because a `displayName` that's only assigned is lost when the cache is restored.

### No handler means No Response

An accessory without a handler still answers. HAP's `Characteristic.handleGetRequest` falls back to the value from its cache, so the switch would show an old state that an automation could act on. `markAccessoryUnavailable` attaches an `onGet` and an `onSet` that throw `SERVICE_COMMUNICATION_FAILURE`, and that's what really shows "No Response". The plugin uses it when the config is invalid, when a single accessory can't be built, and for every accessory when setup fails before the handlers are attached.

### Retry cadence

Retries run at a fixed interval on purpose, without exponential backoff. The wake retry asks a single receiver every 2s, so that it notices quickly when the receiver is ready. If the interval grew, a Shortcut would wait longer than it has to, and one client can't overload the receiver. The backoff that does grow is in the query circuit breaker, where it helps. It doubles its pause while the receiver can't be reached.

## Testing

- The unit tests are in `tests/unit/`, and they use fakes, so nothing touches the network. The platform and device accessories run against a mocked Homebridge/HAP, and the TCP client uses a fake socket.
- The tests compile with the production strict TypeScript settings (`tsconfig.test.json` extends `tsconfig.json`), and only relax `noUnusedLocals`, `noUnusedParameters`, and `noUncheckedIndexedAccess`. Run `npx tsc --noEmit -p tsconfig.test.json` to type-check both trees together. The config repeats `exclude`, because the inherited one excludes `tests` and would cancel its own `include`.
- Coverage has to be at least 80% for statements, branches, functions, and lines. It leaves out declaration files and the three files that only re-export (`api/`, `devices/`, `utils/`). `types/index.ts` and `settings.ts` do count, because they hold `isAccessoryKind` and `readPluginVersion`. The config lists the three files one by one instead of using a pattern, because `!src/**/index.ts` also left out `src/index.ts` (the plugin entry point) and `src/errors/index.ts` without telling anyone.
- **Fakes must model the real object, or they hide the path they cover.** The client only detaches the listeners it added (`socket.off(...)`), and leaves a harmless `error` listener behind. So the socket fake must be a plain `EventEmitter` that doesn't intercept `off()` or `emit()`.

  The HAP fakes have had the same problem twice. A fake `PlatformAccessory` without `on()` made every cached-restore test run the *failure* path, and the tests still passed. When a fixture stands in for a real object, check that the test really reached the happy path, for example with `expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('Skipping accessory'))`.
- `tests/unit/fake-hap.ts` does what HAP does. It stores the requested value when a write handler returns, and leaves it alone when the handler throws. Write through `onChar.write` and check `state.value` and `state.events`, so that a handler that forgets to refuse a write fails its test.
- `tests/unit/fake-receiver.ts` is a receiver behind a fake socket. It can lose power, restart without closing the connection, go silent, refuse power commands, or still be booting. To test a race between two writes, force the order with budgets one millisecond apart and `acceptMs`, and don't rely on real timers.
- In accessory tests, the fake clients spread `writeIntentStubs()` from `tests/unit/fake-client.ts`, and those intents always stay current. Tests about superseded writes use a real `ConcertClient` with a fake socket instead, so that they test the real order.

You need **Node.js 22, 24, or 26** and **Homebridge 2.x**, the same as in `engines` in `package.json`. CI runs these tests on Node 22, 24, and 26.

```bash
npm install
npm run build                         # compile TypeScript to dist/ (commit the result)
npm run lint                          # eslint, warnings are failures
npx tsc --noEmit -p tsconfig.test.json # type-check src + tests together
npm test                              # jest with coverage (NODE_ENV=test)
```

`npm install` doesn't build. There's no `prepare` script, because it would rewrite the committed `dist/` on every install and leave you with changed files. Run `npm run build` yourself and commit the result. Publishing is still safe, because a release rebuilds from a clean `dist/` and fails if the result differs from the committed one.

## Run it in Homebridge

The unit tests never open a socket. To try a build with a receiver, install your checkout and restart Homebridge with debug logging.

```bash
npm run build
npm install -g .
homebridge -D
```

`npm install -g .` installs into the npm prefix of the shell you run it in. If a different npm installed Homebridge, use that one instead, then restart Homebridge with debug logging.

Start with a power switch. A volume preset jumps to its step from any level when you turn it On, so on a real receiver, test power first, and then a level you already use.

The debug log includes the automation frames. There are no secrets in them. When you add a command, check the reply to its query before you ship a set. [docs/PROTOCOL.md](docs/PROTOCOL.md) lists the commands. Factory defaults (`0x05`) and PIN save/restore (`0x06`) stay out of HomeKit.

## Adding new capabilities

Don't edit `src/pagerduty-signals.ts`. It's a copy of the writer in homebridge-pagerduty. To update it, copy a newer version from that plugin's `docs/SIGNALS-AGENT.md`.

1. Read [docs/PROTOCOL.md](docs/PROTOCOL.md) for the commands, the RC5 codes, and which of them have been verified. Try the query on a receiver before you ship a set. See [Run it in Homebridge](#run-it-in-homebridge).
2. Add frame builders in `src/api/protocol.ts`, and parse the response data if you need it.
3. Add methods to `ConcertClient` in `src/api/client.ts`, and pass `zone` in each call.
4. Add a device handler under `src/devices/` that extends `SwitchAccessory`, or `PresetSwitchAccessory` if the switch is "on when the zone matches a target". That gives you the state caching, race protection, and failure logging.
5. Extend `accessories[].type` in `config.schema.json`, `ConcertAccessoryConfig`, and `validateConfig` / `resolveAccessories`. If an out-of-range value is fatal, give a number a `minimum`/`maximum` and a string a `maxLength`, so that the Homebridge UI can't save a config that the plugin refuses to start with.
6. Create the handler in `platform.ts` (`createHandler` and the UUID identity), and add it to `powerHandlers` or `presetHandlers`.
7. Add unit tests for the protocol helpers, the client, the accessory, and the config validation.
8. Update the mapping and the status in PROTOCOL.md, and update FEATURES.md.
9. Run `npm run build` and commit the `dist/` changes.
