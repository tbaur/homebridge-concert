# homebridge-concert

[![Tests](https://github.com/tbaur/homebridge-concert/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-concert/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-concert?style=flat-square)](https://www.npmjs.com/package/homebridge-concert)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-concert?label=downloads&style=flat-square)](https://www.npmjs.com/package/homebridge-concert)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-concert.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Control your **AudioControl Concert XR** receiver, such as the XR-8S, from Apple Home. This Homebridge plugin gives you HomeKit switches for power and standby, for volume presets, and for inputs.

## Features

### Device Support
- **Power switch:** On turns the zone on, and Off puts it into standby
- **Volume preset switch:** It's On when the volume is at the step you chose (0–99, the same number the receiver shows). Turn it On to jump to that step. Turning it Off leaves the level alone
- **Source preset switch:** It's On when the zone is on the input you chose, such as CD. Turn it On to select that input. Turning it Off leaves the input alone
- **As many switches as you need** for one receiver, each for Zone 1 or Zone 2

### Reliability
- **LAN control** on TCP port 50000
- **Polling** every 90s by default, with longer and longer pauses while the receiver can't be reached
- **Catches the remote:** the plugin reads the switches again when you open the Home app, and when the receiver announces a change
- **Wake retries** for volume and source, so your Shortcut doesn't need a fixed wait
- **Last tap wins.** A newer change stops an older one of the same kind on the same zone, if that one is still retrying. So when you run a scene while the receiver is booting, an earlier scene can't undo it. Turning a volume or source switch Off also stops its own On, if that's still retrying
- **Failed commands fail in HomeKit.** A switch reports an error when the receiver can't be reached, or when you set a volume or source while the zone is in standby. You don't see a change that didn't happen
- **No Response** until the plugin has read the receiver, and again after several failed polls in a row
- **Bad config keeps your switches.** If the host or the accessory list is wrong, your switches stay registered, so you keep their rooms, scenes, and automations
- **PagerDuty** *(optional, off by default):* pages you when the receiver couldn't be reached for 3 polls in a row. It needs Node 22.13 or later. On an older Node 22, the plugin still runs, just without the page. See [PagerDuty](docs/README-DETAILED.md#pagerduty)

### Quality
- **Strict TypeScript** and a Jest suite that only passes with at least 80% coverage
- **No analytics**

You'll find every option, the log lines to look for, and more troubleshooting in the [detailed documentation](docs/README-DETAILED.md).

## Quick Start

### 1. Install

**Homebridge UI** (recommended): open Plugins, search for `homebridge-concert`, and install it. Or use the command line:

```bash
npm install -g homebridge-concert
```

### 2. Prepare the receiver

1. In General Settings, set **Control** to **IP**
2. Set **Standby Mode** to **IP and HDMI ON**
3. Give it a static IP or a DHCP reservation, if you can

### 3. Configure

**Homebridge UI** (recommended): set **Host / IP Address**, then add your power, volume, and source switches.

Or edit `config.json`:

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
        { "type": "power", "name": "XR-8S Power", "zone": 1 },
        { "type": "volumePreset", "name": "XR-8S Volume", "zone": 1, "volume": 57 },
        { "type": "sourcePreset", "name": "XR-8S Source", "zone": 1, "source": "CD" }
      ],
      "options": {
        "refreshRate": 90
      }
    }
  ]
}
```

### 4. Restart Homebridge

After the restart, your switches show up in the Home app. The [detailed documentation](docs/README-DETAILED.md#example-shortcut) has an example Shortcut for listening to music, and the log lines you'll see when you run it.

## Supported Devices

| Type | Description |
|------|-------------|
| **AudioControl Concert XR** | XR series with IP automation on TCP 50000. Tested on the XR-8S. The XR-4 has no Zone 2 |

## Configuration Options

You can only have one `Concert` platform block, so each Homebridge controls one receiver. A second block logs an error and doesn't start. For a second receiver, you need a second Homebridge.

| Option | Required | Description |
|--------|:--------:|-------------|
| `name` | ✓ (UI) | The name you see in the Homebridge log. If you edit the config by hand and leave it out, the plugin uses `Concert` |
| `host` | ✓ | The receiver's IP address or hostname. Don't include a port. Use `port` for that |
| `accessories` | ✓ | The list of HomeKit switches. It needs at least one |
| `port` | | The TCP control port (default 50000) |
| `model` | | The model you see in Accessory Information (default `AudioControl Concert XR-8S`) |
| `options.refreshRate` | | How many seconds to wait between polls (default 90). If you enter less than 5, the plugin uses 90. The most it accepts is 86400, and it uses that if you enter more |
| `options.pagerdutySignals` | | Pages you through homebridge-pagerduty. It's off until you turn it on. See [PagerDuty](docs/README-DETAILED.md#pagerduty). |

The [detailed documentation](docs/README-DETAILED.md#full-configuration-reference) explains the accessory fields, the input names, and what happens when you rename a switch or change its volume.

## Not Working?

1. **Control** must be **IP**, and **Standby Mode** must be **IP and HDMI ON**.
2. Check the host and port `50000` in the receiver's Network menu.
3. **No Response** right after a restart is normal until the first poll.
4. If the log says the configuration is invalid, the plugin hasn't started. Your switches stay in their rooms and show No Response until you fix the config and restart Homebridge.
5. **Restart Homebridge** after every config change.

The [full troubleshooting list](docs/README-DETAILED.md#troubleshooting) also covers presets in standby, an IP address that has changed, and polling that goes quiet on purpose.

## Security

The plugin only talks to the LAN address you configured, and it doesn't use any cloud credentials. Anyone who can reach the receiver on your LAN can send it the same commands. Use a static IP if you can. Keep in mind that a volume preset jumps straight to its level, whatever the volume is at that moment. See [SECURITY.md](SECURITY.md).

## Requirements

- Homebridge 2.x
- Node.js 22, 24, or 26. PagerDuty signals need 22.13 or later, but the rest of the plugin doesn't
- An AudioControl Concert XR receiver with IP control turned on

## More Info

- [Detailed documentation](docs/README-DETAILED.md)
- [Features](docs/FEATURES.md)
- [Protocol reference](docs/PROTOCOL.md)
- [Development](DEVELOPMENT.md)
- [Report Issues](https://github.com/tbaur/homebridge-concert/issues)
- [Changelog](CHANGELOG.md)

## Trademarks

homebridge-concert is an independent project. It is not affiliated with or endorsed by AudioControl. AudioControl and Concert XR are trademarks of AAMP of Florida, Inc.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) file for details.
