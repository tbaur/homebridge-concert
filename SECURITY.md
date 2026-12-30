# Security Policy

## Supported Versions

| Version | Supported        |
| ------- | ---------------- |
| 2.x.x   | ✅ Supported     |
| < 2.0   | ❌ Not supported |

2.x needs Homebridge 2.x and Node.js 22, 24, or 26.

## Reporting a Vulnerability

If you find a security problem, please report it privately:

1. **Don't open a public issue**
2. Email the maintainer, or use GitHub's [private vulnerability reporting](https://github.com/tbaur/homebridge-concert/security/advisories/new)
3. Tell us:
   - What you found
   - How to reproduce it
   - What someone could do with it
   - How you'd fix it, if you have an idea

## Security Measures

This is what the plugin does to protect you:

- **LAN-only control** - The plugin only connects to the host and port you configured. It doesn't call any cloud API
- **No credential storage** - There are no passwords, tokens, or API keys to store or refresh
- **PagerDuty signal file** - When signals are on, the plugin writes one row to the signal file, which other plugins can use too. The row says whether the receiver can't be reached. There's no host, switch name, or credential in that row
- **Input validation** - The plugin checks your config against an allowlist when it starts. If `host` or `accessories` is missing or invalid, it doesn't start, and your cached accessories stay registered and show "No Response". The same happens if an accessory has an invalid type, name, zone, volume, or source, or if two accessories have the same identity. If `port` or `refreshRate` is out of range, the plugin logs a warning and uses a safe default or the maximum
- **Log injection resistance** - Before the plugin logs a value from your config or from the accessory cache, it replaces control characters and shortens the text. If a `name` or `model` has control characters in it, the plugin rejects it and doesn't start. That way, nobody can use `config.json` or a changed accessory cache to fake a log line that seems to come from something else
- **Request timeouts** - The plugin only waits a limited time for a connection or a reply, so a receiver that hangs can't block Homebridge
- **Response size cap** - The plugin limits how much of a TCP response it keeps, so a device that misbehaves can't make it use more and more memory
- **Wire data is never trusted** - The plugin checks the length of a response before every read, and looks up answer codes in a `Map`, not in a plain object. If the data is unknown or out of range, the plugin raises a typed `ProtocolError`
- **Dependency auditing** - The Tests workflow runs `npm audit`. It fails on any moderate or worse advisory in a runtime dependency, and on any high or worse advisory anywhere in the tree. The plugin has no runtime dependencies, so the first check has nothing to find, and it must stay that way. The `security` job of that workflow is a required check, and the build job of the release workflow repeats the runtime audit before every release. OSV-Scanner covers the full tree on pull requests, merge groups, pushes to `main`, and once a week
- **Pinned supply chain** - GitHub Actions and reusable workflows are pinned to commit SHAs. Only the publish job can publish through OIDC, and the npm CLI it uses is pinned to an exact version. That job doesn't run any code from the package. It publishes a tarball that a separate build job packed after it installed with `--ignore-scripts`, so no dependency or development tool runs where publishing credentials are available

## Best Practices for Users

1. Give the receiver a static IP or a DHCP reservation, if you can, so that its address doesn't change
2. Keep Homebridge and this plugin up to date
3. Run Homebridge with as few system privileges as you can
4. Use Homebridge's secure remote access features, and don't open it directly to the internet
5. Remember that anyone on your LAN who can reach TCP port 50000 can send the same automation commands: power, volume, and anything else that the protocol accepts
6. Choose your volume presets carefully. When you turn one On, the receiver jumps straight to that level

## Configuration Handling

- The plugin reads `host`, `port`, `accessories`, and the other options from the Homebridge platform config. Homebridge keeps that config in plain text, so the best protection is to secure the machine that Homebridge runs on.
- The plugin never logs credentials, because it doesn't have any. The log does contain the receiver's address and the names of your switches. If something fails, it can also contain a file path, and your username can be part of that path. In debug mode, the log also contains hex dumps of the automation frames that read and set power, volume, and source. There are no secrets in those.
- Before you post a log in public, keep only the lines from this plugin. Homebridge prints your HomeKit setup code when it starts, so never post that part. In the lines that are left, replace the receiver's address everywhere, and its old address if you changed it. Also remove your username from any file path, and change every switch name that you don't want to share.

## Response Timeline

- **First reply**: Within 48 hours
- **Initial assessment**: Within 1 week
- **Fix timeline**: Depends on severity
  - Critical: 24-48 hours
  - High: 1 week
  - Medium: 2 weeks
  - Low: Next release
