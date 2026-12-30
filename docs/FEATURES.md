# Features

**homebridge-concert**

This is a checklist of what the plugin can do. To read what you'll see in the Home app and in the log, go to the [detailed documentation](README-DETAILED.md). [PROTOCOL.md](PROTOCOL.md) lists the receiver's commands, including the ones that this plugin doesn't use.

## Built

### Switches

- ✅ Power on / standby (`type: power`). On turns the zone on, and Off puts it into standby
- ✅ Volume preset (`type: volumePreset`). It's On when the zone's volume is at the step you chose, 0–99, the same number the receiver shows. Turn it On to jump to that step. Turning it Off leaves the level alone
- ✅ Source preset (`type: sourcePreset`). It's On when the zone is on the input you chose, such as CD. Turn it On to select that input. Turning it Off leaves the input alone
- ✅ As many switches as you need for one receiver, each for Zone 1 or Zone 2
- ✅ If Zone 2 is set to "follow Zone 1", the plugin reads Zone 1, so a Zone 2 source switch still matches the input you hear
- ✅ `DISPLAY` only works on Zone 1. If you use it on Zone 2, the plugin rejects it and doesn't start. The XR-4 has no Zone 2
- ✅ One receiver per Homebridge. A second `Concert` block logs an error and doesn't start, so a second receiver needs its own Homebridge

### Reliability

- ✅ LAN control on TCP port 50000. The plugin opens one connection and keeps using it. If a request gets no reply after 1 second, the plugin sends it again on the same connection. It drops the connection if the receiver closes it, or if nothing answers for 5 seconds, or for 1.5 seconds when a change from HomeKit is waiting
- ✅ Commands run one at a time, so a receiver in standby never has to deal with two at once
- ✅ Polling, every 90 seconds by default. If you enter less than 5 seconds, the plugin uses 90. The most it accepts is 86400 seconds, and it uses that if you enter more. It waits up to 5 seconds for a connection, and just as long for a response
- ✅ While the receiver is still waking up, it may refuse a volume or source On, or not answer it. HomeKit then shows On, also when it reads the switch again, and the plugin keeps trying for up to 60 seconds. That works whether HomeKit or the remote turned the zone on, and however many switches one scene sets. You only see the "receiver is not ready" line in the log if this has already taken 30 seconds
- ✅ A change only counts as done when the receiver acknowledges the exact command that was sent, or reports the new state, or when the plugin reads that state back because the reply went missing. A reply with a different state, or for a different command, doesn't count. After a change, the plugin reads every switch again
- ✅ The last tap wins. A newer change stops an older one of the same kind on the same zone, if that one is still retrying. Putting a zone into standby stops its volume and input retries. Turning a volume or source switch Off stops its own On, if that's still retrying
- ✅ You don't have to wait for the next poll to see a change made with the remote or the front panel. The plugin also reads the receiver when HomeKit reads a switch (such as when you open the Home app), when the receiver announces a change, and when you turn a volume or source switch Off. When HomeKit reads a switch, the plugin reads the receiver at once, or within 5 seconds if it had only just done that
- ✅ The plugin sends every volume or source On, even if the switch already says On, because the level or input may have changed since the last poll. If you turn the same switch On again while its first command is still running, both share that command
- ✅ A change fails in HomeKit when the receiver can't be reached: it refuses the connection, its hostname can't be looked up, it never accepts a connection, or it lost power while the connection was open. HomeKit gets the error within 3 seconds, or about 4 when several commands wait for one connection
- ✅ A volume or source On fails in HomeKit when the receiver says that the zone is in standby and no power-on is waking it. If the receiver says nothing, or refuses to say, the plugin doesn't assume that it's in standby
- ✅ If the receiver refuses a power On but the zone is already on, that counts as done. If the receiver refuses to say whether it's on, the plugin sends the command again every 2 seconds for up to 60 seconds
- ✅ When you tap a switch, your change doesn't wait for a poll that gets no answer. The poll gives way, and the plugin repeats it afterwards
- ✅ When a change fails, the switch goes back to the last value the plugin read from the receiver. If it hasn't read anything yet, the switch goes back to what HomeKit showed before the change, and then shows No Response. The same happens to a change that HomeKit was told is done while the receiver was waking. If the Home app is open, you see all of this without opening it again
- ✅ The switches show No Response until the plugin has read the receiver, and again after three failed polls in a row, even while the Home app keeps reading. After one failure, they keep the last known state
- ✅ Volume and source presets show Off while the zone is in standby, even if that zone has no power switch
- ✅ When you turn one preset On, the plugin reads the others again, so two volume levels or two inputs never stay On together
- ✅ If your config has a mistake, the cached switches stay registered, so a typo doesn't cost you your rooms, scenes, and automations
- ✅ The plugin recognizes a switch by its type, its zone, and its volume or source. The receiver's address isn't part of that, so you keep your switches when its IP changes. Older versions did use the address, and the plugin takes over their switches when you upgrade
- ✅ You can rename a switch without losing anything. If you change a preset's volume or source, you get a new accessory, and the old switch's room and automations are gone
- ✅ After repeated connection failures, polling pauses for 30 seconds. Each later pause is twice as long as the one before, up to 10 minutes. If you use a switch during a pause, the plugin still tries. Only scheduled polls start a pause or make it longer, so opening the Home app doesn't. The reads that the Home app causes have a pause of their own. Any reply ends both, even a rejected command
- ✅ When polls start to fail, the first failure is a warning in the log. Later ones only show up in debug mode for an hour, and then there's another warning
- ✅ Optional PagerDuty (`options.pagerdutySignals`, off by default). `receiver-offline` turns on after 3 poll cycles that tried to reach the receiver and got no reply. A rejected command or a standby reply clears it. A paused poll doesn't count. It needs Node 22.13 or later. On an older Node 22, the plugin still runs, just without the page. See [PagerDuty](README-DETAILED.md#pagerduty)
- ✅ The plugin doesn't start if the host is missing, the accessory list is empty, a name is longer than 64 characters, or two switches have the same identity. If the port or refresh rate is wrong, it logs a warning and uses the default or the limit

### Quality

- ✅ Strict TypeScript, plus `noUncheckedIndexedAccess` and `noImplicitOverride`
- ✅ A Jest suite that only passes with at least 80% coverage
- ✅ No analytics
- ✅ No runtime dependencies. The plugin uses Node's `net` module
- ✅ A settings form in the Homebridge UI, from `config.schema.json`
- ✅ Homebridge v2.0+ support
- ✅ Node.js 22, 24, and 26 support

## Out of scope

- ❌ Factory defaults (`0x05`) and PIN save/restore (`0x06`). Those commands can wipe or unlock the receiver, so they stay out of HomeKit

[PROTOCOL.md](PROTOCOL.md) also lists mute, tone, tuner, and the rest of the commands for this family of receivers. If a row there says **No**, that isn't a promise to build it.

## Accessories

| Type | HomeKit service |
|------|-----------------|
| **AudioControl Concert XR** (tested: XR-8S) | Switch (power), Switch (volume preset), Switch (source preset) |

## Protocol surface

[PROTOCOL.md](PROTOCOL.md) has the full list of automation commands, including the ones you can't use from HomeKit.

## Architecture

[DEVELOPMENT.md](../DEVELOPMENT.md) explains how the source is laid out, the design principles, and how to run a build with a receiver.
