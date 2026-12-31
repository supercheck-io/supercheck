# Changelog

Notable changes to the Supercheck Recorder browser extension for Chrome and Edge. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Server changes are listed in the [Supercheck changelog](https://github.com/supercheck-io/supercheck/blob/main/CHANGELOG.md).

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

### Changed

- **Keyboard shortcuts.** **Start recording** is now `Alt+Shift+E` and **Start inspecting** is `Alt+Shift+L`. Chrome did not assign the previous defaults, so they did nothing.

### Fixed

- **Edits while recording.** Code you change in the side panel is kept when the next action is recorded, including comments and your own assertions.
- **Replay.** Resume and step work in every recording, not only in the first one after the browser starts.
- **Repeated clicks.** Clicking the same element again is recorded every time, also with the right button. Only the first click used to be recorded.
- **Quick clicks.** Clicks you make while the page is still busy with the previous one are recorded, in order. They used to be missing from the script.
- **Keys on buttons.** Enter and Space press the focused button while you record. The key was recorded, but the button did nothing, and Space was not recorded.
- **Double-clicked checkbox.** A checkbox you double-click is checked and unchecked once, not three times.
- **Triple click.** A triple click selects all the text of a field while you record, not only one word.
- **File uploads.** A file chosen through a button that opens a hidden file input is recorded on the input, so the recorded test runs.
- **Clear.** After **Clear**, the script starts with the open pages again, also when several tabs are open or recording is stopped. Options from an edited test, such as the viewport or device, are removed too.
- **New tabs and dialogs.** You can edit a recording that opens a new tab or answers a dialog. The editor used to report an error. **Resume** now says why it stops at a step in a new tab. It also accepts a dialog when your edited code does.
- **Starting again.** Starting a recording works the first time when the previous recorder is still open, for example after you closed the recorded tab or canceled debugging. A recording started from Supercheck stays linked to it.
- **Pick locator.** Picking a locator while recording no longer stops the recording, also when you use the keyboard shortcut. Pages that open while you pick are recorded. Moving the cursor in the code no longer ends picking or an assertion.
- **Closed tab.** Closing the recorded tab ends the recording and keeps its code.
- **Interrupted recording.** If the browser stops the extension while you record, the page reacts to clicks again after a few seconds, and you can start the next recording without reloading it.
- **Toolbar.** Every button is visible at the default side panel width. Step over, Clear, color mode and help were cut off. **Record** stays highlighted while you assert a value or a snapshot.
- **Test ID attribute.** The attribute set in the options is used for recorded locators from the next recording on, and added to the recorded test. If you remove it from the code, `data-testid` is used again.
- **Failed connection.** Supercheck is told when the extension could not store the connection or the recording, instead of being told that it worked.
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
