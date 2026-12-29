# Changelog

All notable changes to this project are documented in this file. This file is maintained automatically by [release-please](https://github.com/googleapis/release-please) based on [Conventional Commits](https://www.conventionalcommits.org).

## [2.2.2](https://github.com/tbaur/homebridge-concert/compare/v2.2.1...v2.2.2) (2026-12-29)


### Bug Fixes

* fail a volume or source switch turned On while the zone is in standby ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* notice a change made with the remote when the Home app is opened ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* report commands that never reached the receiver as failed ([#108](https://github.com/tbaur/homebridge-concert/issues/108)) ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* send the volume or source again when its switch already reads On ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* show No Response on every switch when setup fails ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* stop a pending volume or source change when its switch is turned Off ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))
* stop showing an unread or outdated state after a failed command ([540a07d](https://github.com/tbaur/homebridge-concert/commit/540a07d4354b690885bb68f3a498855c08d599bf))

## [2.2.1](https://github.com/tbaur/homebridge-concert/compare/v2.2.0...v2.2.1) (2026-12-20)


### Bug Fixes

* keep lint and test tools away from the published package ([98b6b8f](https://github.com/tbaur/homebridge-concert/commit/98b6b8f3d492cdb7e7aeaa1876bb120ff102ac19))

## [2.2.0](https://github.com/tbaur/homebridge-concert/compare/v2.1.5...v2.2.0) (2026-12-08)


### Features

* log Platform ready when startup finishes ([#95](https://github.com/tbaur/homebridge-concert/issues/95)) ([d8f0a76](https://github.com/tbaur/homebridge-concert/commit/d8f0a76606ec5e01c8260f574b60964b3240f412))

## [2.1.5](https://github.com/tbaur/homebridge-concert/compare/v2.1.4...v2.1.5) (2026-12-06)


### Bug Fixes

* retry PagerDuty signal writes that fail ([#91](https://github.com/tbaur/homebridge-concert/issues/91)) ([a319690](https://github.com/tbaur/homebridge-concert/commit/a31969069b5e43da69fb2d581bf47459f5cfbbd6))

## [2.1.4](https://github.com/tbaur/homebridge-concert/compare/v2.1.3...v2.1.4) (2026-11-29)


### Bug Fixes

* let the last HomeKit write win while the receiver wakes ([#88](https://github.com/tbaur/homebridge-concert/issues/88)) ([17e2386](https://github.com/tbaur/homebridge-concert/commit/17e23869d452ff82a80b2554cdf53297783faa89))

## [2.1.3](https://github.com/tbaur/homebridge-concert/compare/v2.1.2...v2.1.3) (2026-11-06)


### Bug Fixes

* count lock wait against a set's HomeKit budget ([#81](https://github.com/tbaur/homebridge-concert/issues/81)) ([ccd7b06](https://github.com/tbaur/homebridge-concert/commit/ccd7b06b63f3283820b8244e9d50f6c6d3f9b261))

## [2.1.2](https://github.com/tbaur/homebridge-concert/compare/v2.1.1...v2.1.2) (2026-10-28)


### Bug Fixes

* resend an unanswered request on the same connection ([#77](https://github.com/tbaur/homebridge-concert/issues/77)) ([d151f4e](https://github.com/tbaur/homebridge-concert/commit/d151f4e3a2535f05391b4acd8707669501856232))

## [2.1.1](https://github.com/tbaur/homebridge-concert/compare/v2.1.0...v2.1.1) (2026-10-27)


### Bug Fixes

* keep one control connection so polling does not wedge the receiver ([94abc7c](https://github.com/tbaur/homebridge-concert/commit/94abc7c832f79f6970582c5d1937f3b7e7987ab4))

## [2.1.0](https://github.com/tbaur/homebridge-concert/compare/v2.0.0...v2.1.0) (2026-10-25)


### Features

* page when the Concert receiver is unreachable ([8f0764f](https://github.com/tbaur/homebridge-concert/commit/8f0764fa1f8650fafb878e79821c9996b94d9fde))

## [2.0.0](https://github.com/tbaur/homebridge-concert/compare/v1.0.4...v2.0.0) (2026-09-05)


### ⚠ BREAKING CHANGES

* requires Homebridge 2.0 or newer and Node 22, 24 or 26. Homebridge 1.x and Node 20 are no longer supported.

### Bug Fixes

* publish a complete accessory so failures can read as No Response ([#50](https://github.com/tbaur/homebridge-concert/issues/50)) ([b70e4d8](https://github.com/tbaur/homebridge-concert/commit/b70e4d8817251c591b51b8fb086ff2c69a82e6f7))

## [1.0.4](https://github.com/tbaur/homebridge-concert/compare/v1.0.3...v1.0.4) (2026-08-22)


### Bug Fixes

* defer not-ready wake log until 30s ([#44](https://github.com/tbaur/homebridge-concert/issues/44)) ([fab0c4f](https://github.com/tbaur/homebridge-concert/commit/fab0c4f7401546d1840a0ae27f5f72a6cf5e756a))

## [1.0.3](https://github.com/tbaur/homebridge-concert/compare/v1.0.2...v1.0.3) (2026-08-05)


### Bug Fixes

* publish Homebridge verified badge on npm ([24af4f6](https://github.com/tbaur/homebridge-concert/commit/24af4f6e58a04684cbfae7d5bab337290a1d190f))

## [1.0.2](https://github.com/tbaur/homebridge-concert/compare/v1.0.1...v1.0.2) (2026-08-05)


### Bug Fixes

* correct hardware verification claims for volume and source ([071c00b](https://github.com/tbaur/homebridge-concert/commit/071c00bb71120e4f0ad1198dbd90ad5f25bdd01e))

## [1.0.1](https://github.com/tbaur/homebridge-concert/compare/v1.0.0...v1.0.1) (2026-08-05)


### Bug Fixes

* publish supports-hap keyword for Homebridge UI ([9f2124b](https://github.com/tbaur/homebridge-concert/commit/9f2124beb7d78a7bc1990a209ef9e44863969b18))

## [1.0.0](https://github.com/tbaur/homebridge-concert/compare/v0.2.1...v1.0.0) (2026-08-05)


### Miscellaneous Chores

* release 1.0.0 ([a50e219](https://github.com/tbaur/homebridge-concert/commit/a50e2193bb791211b98675bedd9e1ded26dcde92))

## [0.2.1](https://github.com/tbaur/homebridge-concert/compare/v0.2.0...v0.2.1) (2026-08-05)


### Bug Fixes

* stop re-announcing accessory adoption on every restart ([744974e](https://github.com/tbaur/homebridge-concert/commit/744974ef06c9a5ae78f50c1ea95f55729310d53a))

## [0.2.0](https://github.com/tbaur/homebridge-concert/compare/v0.1.11...v0.2.0) (2026-08-05)


### ⚠ BREAKING CHANGES

* Config validation is stricter, so a configuration that previously started may now be rejected: `model` must be a string without control characters, and `accessories[].name` is limited to 64 characters. Switch behaviour also changes visibly — volume and source presets now report Off while the zone is in standby, a switch reports "No Response" until its state has been read and again after repeated poll failures, and a set is acknowledged to HomeKit before a slow wake finishes. Existing accessories are adopted across the identity change, so no re-pairing is required.

### Features

* harden state handling, HomeKit write timing, and supply chain ([87b9cbb](https://github.com/tbaur/homebridge-concert/commit/87b9cbb717c5fca60bf35f1414920f903bac2db1))

## [0.1.11](https://github.com/tbaur/homebridge-concert/compare/v0.1.10...v0.1.11) (2026-08-04)


### Bug Fixes

* log source presets with front-panel labels ([#23](https://github.com/tbaur/homebridge-concert/issues/23)) ([06ff1cb](https://github.com/tbaur/homebridge-concert/commit/06ff1cb4d573b1a6ad19fad36fbae15c6fb2a435))

## [0.1.10](https://github.com/tbaur/homebridge-concert/compare/v0.1.9...v0.1.10) (2026-08-04)


### Features

* add source/input preset HomeKit switches ([#21](https://github.com/tbaur/homebridge-concert/issues/21)) ([23713db](https://github.com/tbaur/homebridge-concert/commit/23713db117fd64fd9cfc7bd0ef8481714296264f))

## [0.1.9](https://github.com/tbaur/homebridge-concert/compare/v0.1.8...v0.1.9) (2026-08-03)


### Bug Fixes

* harden standby polling against XR timeouts ([#19](https://github.com/tbaur/homebridge-concert/issues/19)) ([6a6d9ac](https://github.com/tbaur/homebridge-concert/commit/6a6d9ac488fe316f9ad13204281ea08ac061ec5d))

## [0.1.8](https://github.com/tbaur/homebridge-concert/compare/v0.1.7...v0.1.8) (2026-08-02)


### Features

* retry volume preset set while receiver wakes ([#17](https://github.com/tbaur/homebridge-concert/issues/17)) ([47a894e](https://github.com/tbaur/homebridge-concert/commit/47a894ebe8cfeff8f7fee54175200f01d730ff48))

## [0.1.7](https://github.com/tbaur/homebridge-concert/compare/v0.1.6...v0.1.7) (2026-08-02)


### Bug Fixes

* coalesce repeated volume-preset On writes ([#15](https://github.com/tbaur/homebridge-concert/issues/15)) ([04ef74b](https://github.com/tbaur/homebridge-concert/commit/04ef74b6e415915fae5c45ce078dadc4408b45d3))

## [0.1.6](https://github.com/tbaur/homebridge-concert/compare/v0.1.5...v0.1.6) (2026-08-02)


### Bug Fixes

* repair accessories form binding and clarify logs ([#13](https://github.com/tbaur/homebridge-concert/issues/13)) ([b2fe8d8](https://github.com/tbaur/homebridge-concert/commit/b2fe8d8678660bf8109619069658cd91c9ef6b9c))

## [0.1.5](https://github.com/tbaur/homebridge-concert/compare/v0.1.4...v0.1.5) (2026-08-02)


### Features

* add multi-accessory volume presets ([#11](https://github.com/tbaur/homebridge-concert/issues/11)) ([406d187](https://github.com/tbaur/homebridge-concert/commit/406d1874ea8919f2d15c0c5f5e2b8b5e1dab37d8))

## [0.1.4](https://github.com/tbaur/homebridge-concert/compare/v0.1.3...v0.1.4) (2026-08-01)


### Bug Fixes

* stop labeling HomeKit power sets as external ([#9](https://github.com/tbaur/homebridge-concert/issues/9)) ([83ebacb](https://github.com/tbaur/homebridge-concert/commit/83ebacb5b011e93e45d4a908af1023d97ba84352))

## [0.1.3](https://github.com/tbaur/homebridge-concert/compare/v0.1.2...v0.1.3) (2026-08-01)


### Bug Fixes

* retry silent power queries and shorten poll logs ([#7](https://github.com/tbaur/homebridge-concert/issues/7)) ([ca23016](https://github.com/tbaur/homebridge-concert/commit/ca230160d1d32dccf37d2a05bfac39c8c79d428a))

## [0.1.2](https://github.com/tbaur/homebridge-concert/compare/v0.1.1...v0.1.2) (2026-08-01)


### Bug Fixes

* verify power after missing ack and polish config/logs ([#5](https://github.com/tbaur/homebridge-concert/issues/5)) ([b698706](https://github.com/tbaur/homebridge-concert/commit/b6987066ff8663e4b6c58f25672d83e66fbb133c))

## [0.1.1](https://github.com/tbaur/homebridge-concert/compare/v0.1.0...v0.1.1) (2026-08-01)


### Bug Fixes

* use RC5 discrete power on/off for X/XR control ([#3](https://github.com/tbaur/homebridge-concert/issues/3)) ([36cf150](https://github.com/tbaur/homebridge-concert/commit/36cf150ee97fd3702b8f11938593f10e3ed45406))

## [0.1.0](https://github.com/tbaur/homebridge-concert/releases/tag/v0.1.0) (2026-08-01)

### Features

* initial AudioControl Concert XR power-control plugin
