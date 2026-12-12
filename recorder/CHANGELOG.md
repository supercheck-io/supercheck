# Changelog

Notable changes to the Supercheck Recorder browser extension for Chrome and Edge. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Server changes are listed in the [Supercheck changelog](https://github.com/supercheck-io/supercheck/blob/main/CHANGELOG.md).

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

### Fixed

- **Incognito replay.** Replaying a recording in an incognito window works reliably, and assertions are recorded there too.

## [1.1.0] - 2026-11-06

This release simplifies the settings page and hardens how the extension stores its connection.

### Changed

- **Settings page.** Sign-in comes first, and the self-hosted URL and API key sit in sections you can expand. Switching back to Supercheck Cloud works, and an edited URL is saved before sign-in.
- **Help menu.** The help popover is grouped like the toolbar, with working links.

### Removed

- **Save to Supercheck.** The unused direct-save option is removed. Copy the recorded test into Supercheck instead.

### Security

- **Stored credentials.** The API key handshake and stored credentials are hardened, and the extension trusts only the Supercheck app's own address.

## [1.0.2] - 2026-10-19

### Changed

- **Connecting.** The extension connects to Supercheck Cloud on its own, and reports an invalid key, a rate limit, an unreachable instance or a server error with its own message.

## [1.0.1] - 2026-09-16

### Added

- **Supercheck Recorder.** Record browser interactions in Chrome or Edge as Playwright Test scripts.
