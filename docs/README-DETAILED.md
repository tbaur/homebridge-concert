# homebridge-concert detailed documentation

The [README](../README.md) shows you how to install the plugin, and has a short table of the options. This page has the rest: every option, how the switches behave while the receiver wakes up or drops off the LAN, and the log lines worth searching for.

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

You can only have one `Concert` platform block, so each Homebridge controls one receiver. A second block logs `Only one Concert platform is supported per Homebridge` and doesn't start. For a second receiver, you need a second Homebridge.

| Option | Required | Description |
|--------|:--------:|-------------|
| `name` | ✓ (UI) | The name you see in the Homebridge log. The settings form in the Homebridge UI requires it. If you edit `config.json` by hand and leave it out, the plugin uses `Concert`. |
| `host` | ✓ | The receiver's IP address or hostname. Don't include a port. Use `port` for that. If the value includes a port, the plugin rejects it and doesn't start. Use a static address or a DHCP reservation if you can. |
| `accessories` | ✓ | The list of HomeKit switches. It needs at least one. |
| `port` | | The TCP control port. Default 50000. If the value isn't a valid port, the plugin logs a warning and uses 50000. |
| `model` | | The model you see in HomeKit's Accessory Information. Default `AudioControl Concert XR-8S`. If it's longer than 64 characters, HomeKit cuts it off. |
| `options.refreshRate` | | How many seconds to wait between polls. Default 90. If you enter less than 5, the plugin uses 90. The most it accepts is 86400, and it uses that if you enter more. If the value isn't a whole number, it uses 90. |
| `options.pagerdutySignals` | | Tells homebridge-pagerduty when the receiver can't be reached, with the signal `receiver-offline`. It's off until you turn it on. See [PagerDuty](#pagerduty). Needs Node 22.13 or later. |

### `accessories[]` entries

| Field | Required | Description |
|-------|:--------:|-------------|
| `type` | ✓ | `power`, `volumePreset`, or `sourcePreset` |
| `name` | ✓ | The name in the Home app, 64 characters or fewer. If it's longer, the plugin rejects it and doesn't start. You can rename a switch and keep its room and automations |
| `zone` | | `1` (the main zone, and the default) or `2`. The XR-4 has no Zone 2 |
| `volume` | for `volumePreset` | The receiver's volume step, `0`–`99`, the same number it shows. If you change it, you get a new accessory |
| `source` | for `sourcePreset` | One of the input types listed below. Upper and lower case both work. The Homebridge UI uses upper case. `DISPLAY` only works on Zone 1 |

Source names: `CD`, `BD`, `AV`, `SAT`, `PVR`, `UHD`, `AUX`, `DISPLAY`, `FM`, `DAB`, `NET`, `STB`, `GAME`, `BT`. These are the receiver's input types, so use the type even if the front panel shows a different label. If you use `DISPLAY` on Zone 2, the plugin rejects it and doesn't start.

Each of these stops the plugin from starting: two entries with the same type, zone, and volume or source, a missing `host`, an empty `accessories` list, an accessory name longer than 64 characters, or `DISPLAY` on Zone 2. A wrong port or refresh rate doesn't. The plugin logs a warning, and uses the default or the limit.

## How switches work

| Switch | On means | Set On | Set Off |
|--------|----------|--------|---------|
| Power | The zone is on | Turns the zone on | Puts the zone into standby |
| Volume preset | The volume is at the step you chose | Jumps to that step | Doesn't change the level on the receiver. If the switch is still retrying its On, that stops. Off means "not at this step" |
| Source preset | The zone is on the input you chose | Selects that input | Doesn't change the input. If the switch is still retrying its On, that stops. Off means "not on this input" |

If you turn a volume or source switch On while the receiver is waking up, HomeKit shows On, and keeps showing it while the plugin tries for up to 60 seconds. If it still fails, the switch goes back to the last value the plugin read from the receiver. If the plugin hasn't read anything yet, the switch goes back to what HomeKit showed before, and then shows No Response.

A volume change counts as done when the receiver reports that level. A source change counts as done when the receiver acknowledges the command for that input. Either way, the plugin then reads every switch again, so if the receiver didn't keep a setting, its switch turns Off again.

If a command can't work, it fails in HomeKit and the switch keeps its real value. That happens when the receiver can't be reached, for example because it has no power. It also happens when you turn a volume or source switch On and the receiver says that the zone is in standby, so turn the power on first. While a volume or source switch shows No Response, turning it Off fails too, because the plugin doesn't know what to go back to.

If the receiver is connected but doesn't answer a power command, the plugin keeps checking in the background for up to 60 seconds. HomeKit shows the new power state in the meantime. If the receiver doesn't confirm it, the switch goes back in the same way as above.

A receiver that's still booting may refuse a second power On. If the zone is already on, that counts as done. If the receiver refuses to say whether it's on, the plugin sends the command again every 2 seconds.

The plugin sends every volume or source On, even if the switch already says On. What the switch says comes from the last poll, and someone may have used the front panel or the remote since then.

When you turn one preset On, the plugin reads the others again, so two volume levels or two inputs never stay On together.

The last switch you turn On wins. If a volume or source switch is still retrying while the receiver wakes up, and you turn On another one of the same kind on the same zone, the earlier one stops. The power switch works the same way: if you turn it Off while an earlier On is still being confirmed, that On stops.

Putting a zone into standby also stops any volume or input that's still retrying on that zone. Turning a volume or source switch Off stops its own On, if that's still retrying, and leaves the other switches alone.

In Accessory Information, you see AudioControl as the manufacturer, the model you configured, this plugin's version as the firmware revision, and a serial number. The plugin makes up the serial number once and saves it in the Homebridge accessory cache. If you clear that cache, you get new serial numbers.

## Zones and inputs

Each switch controls Zone 1 or Zone 2. If you don't choose a zone, it's Zone 1.

`DISPLAY` only works on Zone 1. The XR-4 has no Zone 2, so use only Zone 1 switches on that model.

Zone 2 can report "follow Zone 1". When it does, the plugin reads Zone 1 and uses that input, so a Zone 2 source switch still matches the input you hear.

Set `source` to the receiver's input type, such as `CD`, even if the front panel shows a different label.

## Accessory identity

The plugin recognizes a switch by its type, its zone, and its volume or source. The receiver's address isn't part of that. So if DHCP gives the receiver a new address and you change `host` or `port`, you keep the same HomeKit accessories, rooms, scenes, and automations. The log tells you that the address changed.

An older version of this plugin did use the address. When you upgrade from it, the plugin takes over those cached switches instead of replacing them.

If you rename a switch, everything else about it stays the same. If you change a preset's `volume` or `source`, the plugin creates a new accessory and removes the old one, so that switch loses its room, scenes, and automations. Only change a preset's value when you're ready to set it up in the Home app again.

If a mistake in your config stops the plugin from starting, your cached switches stay registered. They show No Response until you fix the config and restart Homebridge. If the plugin removed them, you'd lose rooms and automations that you can't get back by fixing a typo.

## Polling, wake, and No Response

`refreshRate` decides how often the plugin reads the receiver. It reads the power first. Presets of the same kind on the same zone share one request, so all volume presets on Zone 1 share one volume read, and all source presets on Zone 1 share one source read. If a poll is still running when the next one is due, the plugin doesn't start a second one.

The plugin also reads the receiver between polls, so you don't have to wait up to 90 seconds to see a change made with the remote or the front panel:

- **When HomeKit reads a switch,** such as when you open the Home app. The app gets the last known state at once, and the plugin corrects the switches a moment later. It does this at most once every 5 seconds. If you open the app sooner than that after the last reading, the switches are corrected as soon as the 5 seconds are over.
- **When the receiver announces a change** on the open connection. The plugin waits until the receiver has been quiet for half a second, because turning the volume knob announces every step. If your receiver doesn't announce anything, the other two still work.
- **When you turn a volume or source switch Off.** If the switch was out of date, because someone had already chosen another input with the remote, the plugin corrects it right away. Turn it On to select your input again.

If the zone was in standby when the plugin last read its power, the plugin skips the volume and source polls, and the presets show Off. If a zone has presets but no power switch, the plugin still reads its power on every poll, so that the presets know when it's in standby.

The plugin forgets that a zone was in standby after 5 minutes. So if you unplug the receiver while it's in standby, the presets still change to No Response, and don't say Off forever.

The receiver sometimes drops a request and doesn't reply. If there's no reply after 1 second, the plugin sends the request again on the same connection. If nothing answers for 5 seconds, it opens a new connection and tries the query once more. Both are part of the same poll.

If you tap a switch while a query is waiting like that, the query gives way within 1.5 seconds. Your command goes first, and the plugin repeats the query after it.

Until the first successful read, a switch shows No Response instead of a guess. After one failed poll, it keeps the last known state. After three failed polls in a row, it shows No Response again. A read that the Home app caused doesn't count, unless a poll came due while it was running.

When polls start to fail, the first failure is a warning in the log. Later ones only show up in debug mode for an hour, and then there's another warning. That way, a receiver that can't be reached for days doesn't fill the log, but the log still mentions it.

After repeated connection failures, polling pauses, so that the plugin doesn't try to connect at every poll to a receiver that isn't there. The first pause is 30 seconds, and each later one is twice as long as the one before, up to 10 minutes. If you use a switch during a pause, the plugin still tries to send your command.

Only scheduled polls start this pause or make it longer. Opening the Home app during an outage doesn't, so it can't delay the PagerDuty page. The reads that the Home app causes have a pause of their own, on the same schedule, so that they don't open one connection after another to a receiver that says nothing. Both pauses end when a query or a command gets any reply, even if the receiver rejects it.

If the receiver answers a volume or source On with "invalid command in current state", the plugin tries again every 2 seconds for up to 60 seconds. That answer is normal for the first 15–20 seconds of a cold boot. If the receiver still refuses after 30 seconds, the log says that the receiver isn't ready and that the plugin keeps trying. This means a Shortcut can turn the switches On without a fixed Wait.

The plugin keeps trying in these cases:

- You turned the power switch On less than a minute ago, and the zone hasn't come on and gone back to standby since then.
- The receiver says that the zone is on.
- The receiver is there but says nothing, or refuses to say whether the zone is on, for example because someone just turned it on with the remote. It gets the full 60 seconds as well.

If none of these is true and the receiver says that the zone is in standby, the volume or source On fails at once.

The plugin waits up to 5 seconds for a connection, and just as long for a response. A receiver that hangs can't hold up a poll past those limits.

## Example shortcut

A typical Shortcut for listening to music:

1. If **XR-8S Power** is Off, turn it On.
2. If **XR-8S Source** is Off, turn it On. That selects your input, and keeps trying while the receiver wakes up.
3. If **XR-8S Volume** is Off, turn it On. That sets your volume, and keeps trying while the receiver wakes up.
4. Start playback on that source.

To shut down, turn **XR-8S Power** Off. That puts the receiver into standby, which isn't a fault. The volume and source presets then show Off.

## Logs

When Homebridge starts:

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

`Platform ready` means that setup is finished. After it, you see one `(initial)` line for each accessory, once the receiver has answered the first read. If no accessory could be set up, the plugin doesn't poll anything and doesn't log `Platform ready`.

When you run a Shortcut for listening to music:

```text
[Concert] XR-8S Power: ON
[Concert] XR-8S Source: SET CD
[Concert] XR-8S Volume: SET 57
```

When someone uses the remote or the front panel:

```text
[Concert] XR-8S Power: STANDBY (external)
[Concert] XR-8S Source: OFF (source BD, external)
[Concert] XR-8S Volume: OFF (level 40, external)
```

The first read after a restart says `(initial)` instead of `(external)`.

When the receiver is still waking up, 30 seconds after you turned a volume or source On:

```text
[Concert] XR-8S Volume: receiver is not ready (check power); retrying in the background for up to 60s
```

When the receiver doesn't answer, the first failure is a warning. On the third, the switch shows No Response. You only see the later failures in debug mode, including the ones that say polling is paused, and then there's another warning after an hour:

```text
[Concert] XR-8S Power: poll failed: Timed out connecting to 198.51.100.50:50000 zone 1
[Concert] XR-8S Power: state unknown after 3 failed polls; reporting No Response
[Concert] XR-8S Power: poll failed: 198.51.100.50:50000 unreachable for 3 consecutive queries; pausing polls for 30s
[Concert] XR-8S Power: poll recovered
```

The third line is a debug line. It only shows up as a warning if polling was already paused when that switch's polls started to fail, or if polling is paused when the next hourly warning is due.

When the receiver rejects a command, which isn't the same as a receiver that can't be reached:

```text
[Concert] XR-8S Volume: poll failed: volume query rejected: 0x85 (invalid command in current state)
[Concert] XR-8S Volume: SET 57 did not complete: volume set rejected: 0x85 (invalid command in current state)
```

When a command fails and HomeKit shows an error for it:

```text
[Concert] XR-8S Power: set failed: Timed out connecting to 198.51.100.50:50000 zone 1
[Concert] XR-8S Power: set failed: 198.51.100.50:50000 stopped answering and did not accept a new connection (cause: Timed out connecting to 198.51.100.50:50000 zone 1)
[Concert] XR-8S Volume: set failed: zone 1 is in standby; turn it on first (cause: volume set rejected: 0x85 (invalid command in current state))
```

When your config has a mistake and the plugin doesn't start:

```text
[Concert] host is required (IP address or hostname of the AudioControl Concert receiver).
[Concert] Invalid configuration; plugin will not start until it is corrected.
[Concert] 3 cached accessory(ies) will report No Response until the configuration is corrected.
```

The host in these lines is the one from your config. The examples use `198.51.100.50`. Before you post a log in public, read [what to remove from it](../SECURITY.md#configuration-handling).

## PagerDuty

When the receiver can't be reached, this plugin can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty). It needs Node 22.13 or later, and it's off until you turn it on.

On a Node version older than 22.13, the plugin still starts and your switches keep working. If the setting is on, you still see `homebridge-pagerduty support is enabled (receiver-offline)` in the log before the first poll, because the plugin only checks the version when it first has a signal to write. The log then says `PagerDuty signals need Node 22.13 or later; not writing signals`, and the plugin skips the signals.

1. Turn on **Send Signals to PagerDuty** (`options.pagerdutySignals`), next to Refresh Rate.
2. Restart Homebridge.
3. In the homebridge-pagerduty settings, allow homebridge-concert to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step, and what else you can set for each signal.

| Signal | Severity | Active when |
| --- | --- | --- |
| `receiver-offline` | error | 3 poll cycles in a row tried to reach the receiver and got no reply |

A poll cycle counts once for the receiver, no matter how many switches failed in it. When a query gets no answer, the plugin retries it once, and that's part of the same cycle, so a single request without an answer doesn't page you. A cycle doesn't count if it only failed because polling was already paused.

If the receiver says that it's in standby, or rejects a command, that's still a reply, and it clears the page. The summary doesn't include the host or the name of a switch. It says: "Homebridge has not reached the Concert receiver. Its switches may show No Response."

At startup, the plugin logs one line, `homebridge-pagerduty support is enabled (receiver-offline)`, before the first poll. You don't see it if the setting is off, or if your config has a mistake that stops the plugin. You can still see it on Node older than 22.13. In that case, the log tells you about the skipped signals at the first write, as described above. When Homebridge shuts down, the plugin closes the signal store but doesn't clear the signal.

## Troubleshooting

1. **Control** must be **IP**, not RS232.
2. **Standby Mode** must be **IP and HDMI ON**. Otherwise, the receiver doesn't answer while it's in standby.
3. Check the host and port `50000` in the receiver's Network menu.
4. Volume and source presets show Off while the zone is in standby. If you turn one On, you get an error in the Home app, so turn the power on first.
5. Set `source` to the receiver's input type, such as `CD`, even if the front panel shows a different label. `DISPLAY` only works on Zone 1.
6. Restart Homebridge after every config change, even if you only add a switch.
7. **No Response on every switch, with `Invalid configuration; plugin will not start until it is corrected.`** The log line above that one says which field is wrong. Fix it and restart. Your switches stay in their rooms.
8. **No Response right after a restart, with no config error.** That's normal until the first poll. The plugin doesn't guess a state.
9. **Polling goes quiet.** After repeated connection failures, the plugin pauses, so that it doesn't try to connect at every poll to a receiver that isn't there. If you use a switch, the plugin still tries. The first reply starts polling again. The log line for the pause is `unreachable for N consecutive queries; pausing polls`.
10. **A Shortcut turns power On and the volume switch doesn't follow.** The receiver often refuses volume and input for 15–20 seconds after power-on. The plugin keeps trying for 60 seconds. If you see the `receiver is not ready` line, it's still trying.
11. **The receiver's address changed.** Update `host`. You keep your switches. The log says `receiver address changed`.
12. **A preset disappeared from its room after a config edit.** If you change `volume` or `source`, you get a new accessory. If you only rename the switch, you don't.
13. **Paging never happens.** You need Node 22.13 or later, homebridge-pagerduty has to be installed, and homebridge-concert has to be allowed in that plugin's settings. On an older Node 22, the startup line can still say that support is enabled. The first time the plugin has a signal to write, the log says `PagerDuty signals need Node 22.13 or later; not writing signals`. The switches keep working.

## Related docs

- [README](../README.md): how to install the plugin, and the short table of options
- [FEATURES.md](FEATURES.md): a checklist of what the plugin can do
- [PROTOCOL.md](PROTOCOL.md): the receiver's automation commands, including the ones that this plugin doesn't use
- [DEVELOPMENT.md](../DEVELOPMENT.md)
- [SECURITY.md](../SECURITY.md)

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) file for details.
