# homebridge-concert detailed documentation

Install and a short options table live in the [README](../README.md). This page is the rest: every option, how the switches behave while the receiver wakes or drops off the LAN, and the log lines worth searching for.

## Table of Contents

- [Full configuration reference](#full-configuration-reference)
- [How switches work](#how-switches-work)
- [Zones and inputs](#zones-and-inputs)
- [Accessory identity](#accessory-identity)
- [Polling, wake, and No Response](#polling-wake-and-no-response)
- [Example shortcut](#example-shortcut)
- [Logs](#logs)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Related docs](#related-docs)

## Full configuration reference

```json
{
  "platforms": [
    {
      "platform": "Concert",
      "name": "Concert",
      "host": "198.51.100.50",
      "port": 50000,
      "model": "AudioControl Concert XR-8S",
      "accessories": [
        {
          "type": "power",
          "name": "XR-8S Power",
          "zone": 1
        },
        {
          "type": "volumePreset",
          "name": "XR-8S Volume",
          "zone": 1,
          "volume": 57
        },
        {
          "type": "sourcePreset",
          "name": "XR-8S Source",
          "zone": 1,
          "source": "CD"
        }
      ],
      "options": {
        "refreshRate": 90,
        "pagerdutySignals": false
      }
    }
  ]
}
```

Only one `Concert` platform block is supported, so one receiver per Homebridge instance. A second block logs `Only one Concert platform is supported per Homebridge` and does not start. A second receiver needs its own Homebridge.

| Option | Required | Description |
|--------|:--------:|-------------|
| `name` | ✓ (UI) | Plugin instance name in the Homebridge log. Required by the Homebridge UI form. A hand-edited `config.json` that omits it falls back to `Concert`. |
| `host` | ✓ | IP address or hostname of the receiver. Do not include a port; use `port`. A value that includes a port is rejected and the plugin will not start. Prefer a static address or a DHCP reservation. |
| `accessories` | ✓ | Non-empty list of HomeKit switches. |
| `port` | | TCP control port. Default 50000. A value that is not a valid port logs a warning and falls back to 50000. |
| `model` | | String shown in HomeKit Accessory Information. Default `AudioControl Concert XR-8S`. Longer than 64 characters, HomeKit truncates it. |
| `options.refreshRate` | | Seconds between polls. Default 90. Below 5 falls back to 90. Above 86400 is clamped. A non-integer falls back to 90. |
| `options.pagerdutySignals` | | Write `receiver-offline` to homebridge-pagerduty. Off until turned on. See [PagerDuty](#pagerduty). Needs Node 22.13 or later. |

### `accessories[]` entries

| Field | Required | Description |
|-------|:--------:|-------------|
| `type` | ✓ | `power`, `volumePreset`, or `sourcePreset` |
| `name` | ✓ | HomeKit display name, 64 characters or fewer. A longer name is rejected and the plugin will not start. Renaming a switch keeps its room and automations |
| `zone` | | `1` (main, default) or `2`. The XR-4 has no Zone 2 |
| `volume` | for `volumePreset` | The receiver's volume step, `0`–`99`, the same number it shows. Changing it creates a new accessory |
| `source` | for `sourcePreset` | An input type from the list below. Case-insensitive. The Homebridge UI offers the uppercase form. `DISPLAY` is Zone 1 only |

Source names: `CD`, `BD`, `AV`, `SAT`, `PVR`, `UHD`, `AUX`, `DISPLAY`, `FM`, `DAB`, `NET`, `STB`, `GAME`, `BT`. These are the receiver's input types. Match the type, even when the front panel shows a different label. `DISPLAY` on Zone 2 is rejected and the plugin will not start.

Duplicate identity (same type, zone, and volume or source) is rejected at startup. A missing `host`, an empty `accessories` list, an accessory name longer than 64 characters, or `DISPLAY` on Zone 2 is fatal. A bad port or refresh rate is not: the plugin warns and uses the default or the clamp.

## How switches work

| Switch | On means | Set On | Set Off |
|--------|----------|--------|---------|
| Power | The zone is powered | Power the zone on | Put the zone into standby |
| Volume preset | Volume equals the configured step | Jump to that step | The level on the receiver does not change. An On that is still retrying stops. Off means "not at this step" |
| Source preset | The zone is on the configured input | Select that input | The input does not change. An On that is still retrying stops. Off means "not on this input" |

When you turn a volume or source switch On while the receiver is waking, HomeKit shows On, and reads keep reporting On while the plugin tries for up to 60 seconds. If it still fails, the switch goes back to the last value read from the receiver. If nothing has been read yet, it goes back to what HomeKit showed before, and then reports No Response. A volume set counts as done when the receiver reports that level. A source set counts as done when the receiver acknowledges that input's command. Either way, the plugin then re-reads every switch, so a switch whose setting did not take turns Off again.

A command that cannot work fails in HomeKit, and the switch keeps its real value. That happens when the receiver cannot be reached, for example because it has no power, and when you turn a volume or source switch On and the receiver says that the zone is in standby. Turn the power on first. While a switch reports No Response, turning a volume or source switch Off also fails, because the plugin does not know what to go back to.

A power command that a connected receiver does not answer is confirmed in the background for up to 60 seconds. HomeKit shows the new power state meanwhile. If the receiver does not confirm it, the switch goes back in the same way. A receiver that is still booting may refuse a second power On. That counts as done when the zone is already on. If it refuses to say, the command is sent again every 2 seconds.

Every volume or source On is sent, even when the switch already reads On. That reading comes from the last poll, and someone may have used the front panel or the remote since then.

Turning one preset On re-reads the others, so two volume levels or two inputs are never both On.

The last switch you turn On wins. If a volume or source switch is still retrying while the receiver wakes and you turn On another one of the same kind on the same zone, the earlier one stops. The same applies to the power switch: turning it Off while an earlier On is still being confirmed stops that On. Putting a zone into standby also stops any volume or input still retrying on that zone. Turning a volume or source switch Off stops its own On if that is still retrying, and leaves the other switches alone.

Accessory Information shows manufacturer AudioControl, the configured model, this plugin's version as the firmware revision, and a serial number generated once and stored in the Homebridge accessory cache. Clearing that cache issues new serial numbers.

## Zones and inputs

Each switch targets Zone 1 or Zone 2. Zone 1 is the default.

`DISPLAY` is Zone 1 only. The XR-4 has no Zone 2, so use Zone 1 switches only on that model.

Zone 2 can report "follow Zone 1". The plugin reads Zone 1 and uses that input, so a Zone 2 source switch still tracks the input you hear.

Match `source` to the receiver's input type, for example `CD`, even when the front panel shows a different label.

## Accessory identity

A switch's identity is its type, zone, and volume or source. The receiver's address is not part of it. Changing `host` or `port` after a DHCP lease moves keeps the same HomeKit accessories, rooms, scenes, and automations. The log records the address change.

An older version of this plugin did include the address in the identity. Those cached switches are adopted on upgrade rather than replaced.

Renaming a switch is applied in place. Changing a preset's `volume` or `source` creates a new accessory and removes the old one, so that switch loses its room, scenes, and automations. Change a preset value only when you are ready to place it again in the Home app.

A fatal config error leaves cached switches registered. They report No Response until the config is valid and Homebridge is restarted. Unregistering them would drop rooms and automations that fixing a typo cannot restore.

## Polling, wake, and No Response

`refreshRate` is how often the plugin reads the receiver. Power is read first. Presets of the same kind on the same zone share one request: all volume presets on Zone 1 share one volume read, and all source presets on Zone 1 share one source read. A poll that is still running when the next tick fires is not started twice.

The plugin also reads the receiver between polls, so that a change made with the remote or the front panel does not wait up to 90 seconds:

- **When HomeKit reads a switch,** as when you open the Home app. The app gets the last known state at once, and the switches are corrected a moment later. This happens at most once every 5 seconds. If you open the app sooner than that after the last reading, the switches are corrected as soon as the 5 seconds are over.
- **When the receiver announces a change** on the open connection. The plugin waits until it has been quiet for half a second, because turning the volume knob announces every step. A receiver that announces nothing is still covered by the other two.
- **When you turn a volume or source switch Off.** If the switch was out of date, because the remote had already chosen another input, it is corrected right away. Turn it On to select it again.

Volume and source polls are skipped, and the presets report Off, while the zone was last seen in standby. A zone with presets but no power switch still gets its power read on every poll, so its presets know when it is in standby. That memory expires after 5 minutes, so a receiver that was unplugged in standby still reaches No Response instead of reporting Off forever.

The receiver sometimes drops a request without replying. A request with no reply after 1 second is sent again on the same connection. If nothing answers for 5 seconds, the plugin opens a new connection and tries the query once more. Both are part of the same poll. If you tap a switch while a query waits like that, the query gives way within 1.5 seconds, the command goes first, and the query is repeated after it.

Until the first successful read, a switch reports No Response rather than a guessed value. One failed poll keeps the last known state. Three failed polls in a row report No Response again. A read that the Home app set off does not count, unless a poll came due while it was running. The first failure in a streak is a warning. Later ones stay at debug for an hour, then warn again, so a receiver that is down for days does not fill the log and does not disappear from it.

After repeated connection failures, polling pauses instead of dialing an absent receiver every tick. The pause starts at 30 seconds and doubles, up to 10 minutes. Only scheduled polls start or lengthen the pause. Opening the Home app during an outage does not, so it does not delay the PagerDuty page. The reads that it sets off get a pause of their own, on the same schedule, so that they do not open one connection after another to a receiver that says nothing. A HomeKit set still tries. Both pauses end when a query or a set gets any reply, including a rejected command.

A volume or source On retries every 2 seconds for up to 60 seconds while the receiver returns "invalid command in current state", which is normal for the first 15–20 seconds of a cold boot. If it is still refusing after 30 seconds, the log says the receiver is not ready and that retries continue. A Shortcut can turn the switches On without a fixed Wait. This applies for a minute after the power switch was turned On, unless the zone has come on and gone back to standby since, and whenever the receiver says that the zone is on. When it says the zone is in standby, the volume or source On fails at once. A receiver that is there but says nothing, or refuses that question too, for example because someone just turned it on with the remote, gets the full 60 seconds as well.

Connect and response waits are 5 seconds each. A stalled receiver cannot hold the poll open past those limits.

## Example shortcut

Typical listen shortcut:

1. If **XR-8S Power** is Off, turn it On.
2. If **XR-8S Source** is Off, turn it On. That selects the configured input and retries while the receiver wakes.
3. If **XR-8S Volume** is Off, turn it On. That sets the configured level and retries while the receiver wakes.
4. Start playback on that source.

Shutdown: turn **XR-8S Power** Off. That is standby, not a fault. Volume and source presets then report Off.

## Logs

Startup:

```text
[Concert] Initializing Concert platform
[Concert] homebridge-concert vX.Y.Z → 198.51.100.50:50000 (AudioControl Concert XR-8S)
[Concert] Registering accessory "XR-8S Power" (z1:power) at 198.51.100.50:50000
[Concert] Restored accessory "XR-8S Volume" (z1:vol:57) at 198.51.100.50:50000
[Concert] Polling accessory state every 90s
[Concert] Platform ready
[Concert] XR-8S Power: ON (initial)
[Concert] XR-8S Volume: OFF (level 40, initial)
```

`Platform ready` means setup is finished. The `(initial)` lines follow, one per accessory, once the first read of the receiver answers. If no accessory could be set up, nothing is polled and `Platform ready` is not logged.

A listen shortcut:

```text
[Concert] XR-8S Power: ON
[Concert] XR-8S Source: SET CD
[Concert] XR-8S Volume: SET 57
```

The receiver changed from the remote or the front panel:

```text
[Concert] XR-8S Power: STANDBY (external)
[Concert] XR-8S Source: OFF (source BD, external)
[Concert] XR-8S Volume: OFF (level 40, external)
```

The first read after a restart says `(initial)` instead of `(external)`.

Still waking, 30 seconds after a volume or source On:

```text
[Concert] XR-8S Volume: receiver is not ready (check power); retrying in the background for up to 60s
```

The receiver is not answering. The first failure is a warning. On the third, the switch reports No Response. Later failures in the same streak are logged at debug, including the ones that say polling is paused, and warn again after an hour:

```text
[Concert] XR-8S Power: poll failed: Timed out connecting to 198.51.100.50:50000 zone 1
[Concert] XR-8S Power: state unknown after 3 failed polls; reporting No Response
[Concert] XR-8S Power: poll failed: 198.51.100.50:50000 unreachable for 3 consecutive queries; pausing polls for 30s
[Concert] XR-8S Power: poll recovered
```

The third line is a debug line. It shows up as a warning only on a switch whose first failure in the streak was a paused poll.

A command the receiver rejected, which is not the same as unreachable:

```text
[Concert] XR-8S Volume: poll failed: volume query rejected: 0x85 (invalid command in current state)
[Concert] XR-8S Volume: SET 57 did not complete: volume set rejected: 0x85 (invalid command in current state)
```

A command that failed. HomeKit shows an error for it:

```text
[Concert] XR-8S Power: set failed: Timed out connecting to 198.51.100.50:50000 zone 1
[Concert] XR-8S Power: set failed: 198.51.100.50:50000 stopped answering and did not accept a new connection (cause: Timed out connecting to 198.51.100.50:50000 zone 1)
[Concert] XR-8S Volume: set failed: zone 1 is in standby; turn it on first (cause: volume set rejected: 0x85 (invalid command in current state))
```

Config that will not start:

```text
[Concert] host is required (IP address or hostname of the AudioControl Concert receiver).
[Concert] Invalid configuration; plugin will not start until it is corrected.
[Concert] 3 cached accessory(ies) will report No Response until the configuration is corrected.
```

The host in these lines is the one in your config. The examples use `198.51.100.50`.

## PagerDuty

This plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when the receiver cannot be reached. It needs Node 22.13 or later. The setting is off until you turn it on.

On Node older than 22.13 the plugin still starts. With the setting on, it still logs `homebridge-pagerduty support is enabled (receiver-offline)` before the first poll. The version check happens the first time a signal would be written. The log then says `PagerDuty signals need Node 22.13 or later; not writing signals`, and signals are skipped. The switches keep working.

1. Turn on **Send Signals to PagerDuty** (`options.pagerdutySignals`) next to Refresh Rate.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-concert to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step and what else you can set for each signal.

| Signal | Severity | Active when |
| --- | --- | --- |
| `receiver-offline` | error | 3 poll cycles in a row dialed the receiver and got no reply |

A poll cycle counts once for the receiver, however many switches failed in it. The one automatic retry of a silent query is inside that cycle, so a single silent request does not page. A cycle that fails only because polling was already paused does not count.

Standby is a reply. A command the receiver rejects is a reply. Either one clears the page. The summary does not include the host or a switch name: "Homebridge has not reached the Concert receiver. Its switches may show No Response."

At startup the plugin logs one line, `homebridge-pagerduty support is enabled (receiver-offline)`, before the first poll. It is not logged when the setting is off or when startup validation failed. On Node older than 22.13 that line can still appear; the skip is logged on the first write, as described above. Shutdown closes the store and does not clear the signal.

## Troubleshooting

1. **Control** must be **IP**, not RS232.
2. **Standby Mode** must be **IP and HDMI ON**, or the receiver will not answer while it is in standby.
3. Confirm the host and port `50000` in the receiver's Network menu.
4. Volume and source presets report Off while the zone is in standby, and turning one On fails with an error in the Home app. Power on first.
5. Match `source` to the receiver's input type, for example `CD`, even when the front panel shows a different label. `DISPLAY` is Zone 1 only.
6. Restart Homebridge after any config change, including a new switch.
7. **No Response on every switch, with `Invalid configuration; plugin will not start until it is corrected.`** The log line above that one names the field. Fix it and restart. The switches stay in their rooms.
8. **No Response right after a restart, with no config error.** Normal until the first poll. The plugin does not guess a state.
9. **Polling goes quiet.** After repeated connection failures the plugin pauses instead of dialing an absent receiver every tick. A HomeKit set still tries. One success resumes polling. The pause line is `unreachable for N consecutive queries; pausing polls`.
10. **A Shortcut turns power On and the volume switch does not follow.** The receiver often refuses volume and input for 15–20 seconds after power-on. The plugin retries for 60 seconds. The `receiver is not ready` line means that wait is still running.
11. **The receiver's address changed.** Update `host`. Existing switches stay. The log says `receiver address changed`.
12. **A preset disappeared from its room after a config edit.** Changing `volume` or `source` publishes a new accessory. Renaming does not.
13. **Paging never happens.** Signals need Node 22.13 or later, homebridge-pagerduty installed, and homebridge-concert allowed in that plugin's settings. On an older Node 22 the startup line can still say support is enabled. The first time a signal would be written, the log says `PagerDuty signals need Node 22.13 or later; not writing signals`. The switches keep working.

## Related docs

- [README](../README.md): install and the short options table
- [FEATURES.md](FEATURES.md): feature checklist
- [PROTOCOL.md](PROTOCOL.md): the automation command catalog, including commands this plugin does not expose
- [DEVELOPMENT.md](../DEVELOPMENT.md)
- [SECURITY.md](../SECURITY.md)

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) file for details.
