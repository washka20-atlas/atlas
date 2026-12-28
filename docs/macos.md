# Atlas for macOS

Atlas runs on macOS 14 or later. Each build targets one CPU architecture. Use an arm64 build for Apple silicon or an x86_64 build for Intel. The app includes its local library service, Python runtime, relay helper, optional internet transport and task tools. You do not need Python, Go, or Docker on the computer running the app.

## Install from a disk image

1. Find the [latest stable release](https://github.com/washka20/atlas/releases/latest). Download the DMG ending in `arm64` for Apple silicon or `x86_64` for Intel. Compare its SHA-256 digest with the checksum list on the release page. For 0.4.6, use [SHA256SUMS-0.4.6](https://github.com/washka20/atlas/releases/download/v0.4.6/SHA256SUMS-0.4.6) for both Mac builds. The [build instructions](#build-from-a-trusted-checkout) are also available.
2. Open the image in Finder and drag `Атлас.app` to Applications. Finder may display the app as Atlas in English. Eject the image and open the copy in Applications.
3. Complete [first-run setup and practice](first-run.md) if prompted. For an existing library, choose **Tutorial** to try the lesson. Choose **Settings → Appearance and controls** at any time. Switch language and theme manually or follow macOS. The illustration, canvas mark, browser icon and running Dock icon respond to the theme. The file icon in Finder uses the standard light artwork. The initial language follows macOS, with English as the fallback. Application menus, toolbar labels and tooltips update without reopening your board. Parts of the system file chooser and privacy dialogs follow macOS language settings.
4. Work locally or join a project with an invitation. The [Linux service](linux.md) is optional for local work. [Model connections](providers.md) are configured separately on each Mac.

**Signing.** The build scripts use ad hoc signatures. They check bundle integrity, but they do not establish developer identity. These builds do not have a Developer ID signature or [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution). [Gatekeeper](https://support.apple.com/en-us/102445) may block a downloaded copy. Use a trusted local build when a notarized release is unavailable. Leave system security controls enabled.

## Local notifications

Choose **Window → Enable Notifications…** to opt in on this Mac. Only this menu action can request [notification permission](https://developer.apple.com/documentation/usernotifications/asking-permission-to-use-notifications). If permission was denied, allow Atlas in System Settings → Notifications and enable it again from the Window menu.

An eligible update can show a generic alert while Atlas is running. Message text is hidden by default. Set quiet hours in **Notifications and data**. If you turn off **Hide notification previews**, an alert for an ordinary incoming chat message can include up to 120 characters. Leave previews hidden if other people can see your lock screen. Clicking it opens the project in a separate window. Access still depends on project membership. Quit Atlas to stop receiving new events or select **Window → Disable Notifications** to keep using the app without alerts. No permission prompts or notifications run in the test profile.

## Personal project backups

Open **Settings → Notifications and data → Backups**. Automatic backups start off. Select **Back up now** for a manual save, or turn on automatic copies for this Mac. The first run captures eligible projects. While Atlas is running, it then checks for changes every 5, 15, 30 or 60 minutes. Choose 5, 10 or 20 copies per project. The default is 10 copies with a 15-minute interval. Turning automatic backups off keeps previous files and leaves manual backup and restore available.

**Before assistant edits** saves an extra personal copy before applying an assistant's change. If a required backup fails, resolve the error and review the change again. In-place edits also save an independent version checkpoint inside the project, even in a shared room or when automatic backups are off.

To recover, open **All backups**, select a saved project and date, choose **Restore** and confirm. Atlas creates a new personal item and leaves the original intact. Check the restored screens and version history before deleting anything. Use the in-app restore for private conversations. Importing the same file through ordinary project import handles the portable project content only.

| Included | Outside the backup |
|---|---|
| Personal boards and single artifacts stored in the library | Shared rooms, bundled examples, external workspace and items in Trash |
| Saved screens, resources, layouts, notes, version history and review comments | Unsaved prototype input, assistant credentials, permissions and task records |
| Pins, discussion status and human messages | Assistant responses and request context |

Backups are local files in `~/Library/Application Support/AtlasCanvas/Backups/`. They may contain private content. Atlas skips some known secret patterns but cannot identify all sensitive data. The overall limit is 256 MiB or 200 files. A single archive must fit in 63 MiB. Older history can be pruned to stay within the limits. If even the most recent copy of every project cannot fit, Atlas reports the problem and keeps the previous copies. For protection against loss of the device, keep a separate protected backup of the full library and any external files.

## Update and rollback

For releases from 0.2.0 onward, use **Atlas → Check for Updates…** or the **Update** button. Read [how Atlas verifies updates](updates.md) before publishing a release or running a fork. Update both Macs for the current development-approval protocol. An earlier client can display the conversation but cannot supply proof that its approval belongs to the current vote.

For a manual update, quit Atlas before making a backup. Keep a compressed archive of the previous app and a copy of the entire `~/Library/Application Support/AtlasCanvas/` directory, including any SQLite companion files. Preserve any older workspace separately. Keep the backup private. An application folder backup does not include credentials stored in Keychain.

Replace only the application bundle. The local library remains in Application Support. To roll back, quit Atlas, preserve the current library separately, and restore the previous application together with its matching library snapshot. Restoring an older snapshot without preserving recent changes may discard unsynchronized edits.

## Build from a trusted checkout

Use a Mac with Xcode Command Line Tools, Git, and the Go version specified in `server/go.mod`. Both architectures require Rust 1.91 or later and Cargo to compile the optional internet transport. Intel also builds the Python cryptography module from source. The build downloads a separate CPython runtime, so it requires network access and leaves the system Python installation untouched.

From the repository root, create a private build environment and a fresh output directory.

```sh
work=$(mktemp -d)
macOS/build-python.sh "$work/atlas-python"
export ATLAS_PYTHON="$work/atlas-python/venv/bin/python"
out="$work/release"
macOS/build.sh "$out"
macOS/dmg.sh "$out"
```

The first script verifies the SHA-256 digest of the architecture-specific [CPython 3.13.18 archive](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215). It installs hash-pinned Python packages and checks the resulting environment against `requirements-build.txt`. Give it a fresh directory on each run. Keep both `python/` and `venv/` there until packaging is complete.

On Apple silicon the build uses a precompiled wheel for [cryptography 51.0.1](https://pypi.org/project/cryptography/51.0.1/#files). That release has no macOS Intel wheel. On Intel the script verifies the package source and [OpenSSL 3.5.10](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10), builds OpenSSL for macOS 14, then [links it statically](https://cryptography.io/en/latest/installation/#building-cryptography-on-macos). This avoids importing Homebrew libraries that depend on the runner’s newer macOS version. The first Intel build can take several minutes.

[The Sparkle bootstrap](../macOS/sparkle.sh) downloads [Sparkle 2.11.1](https://github.com/sparkle-project/Sparkle/releases/tag/2.11.1), checks its pinned SHA-256 digest and verifies the framework before linking. Set `ATLAS_SPARKLE_ARCHIVE` to an existing copy of the same archive to reuse it. The signing tools stay outside the application.

`macOS/build.sh` compiles the Swift shell and the Go and Rust helpers, collects the local service and dependencies with [PyInstaller](https://pyinstaller.org/en/stable/usage.html), and verifies signatures and the minimum OS versions of the Mach-O files. `macOS/dmg.sh` packages the app with an Applications shortcut and verifies the image. Neither script installs the app.

Run the build on a Mac with the target CPU architecture and matching Swift and Go tools. Use an isolated output directory. A repeat build replaces the previous generated bundle and image there. When updating dependencies, update the corresponding hash pins in `macOS/build-python.sh` and verify both architectures. Do not edit the minimum OS values in a compiled binary to make it pass the compatibility check.

### Bundle layout

| Location under `Атлас.app/Contents/` | Purpose |
|---|---|
| `MacOS/Atlas` | Native AppKit window and WebKit navigation |
| `MacOS/atlas-host` | Local service launched over a private process pipe |
| `MacOS/atlas-sync` | Native relay executable passed as `ATLAS_RELAY_BINARY` |
| `MacOS/atlas-internet` | Opt-in iroh transport passed as `ATLAS_INTERNET_BINARY` |
| `MacOS/atlas-host tools` | [Task CLI and stdio MCP server](team-tools.md) |
| `Frameworks/` | Embedded Python runtime, native modules, and PyInstaller links |
| `Resources/ROOT/` | Packaged viewer, library, UI assets, and demonstration files |

The build takes the demo workspace and examples from the Git revision at `HEAD`. It excludes the user's working library, local database, exports, artifacts, and generated catalog. Package links must be preserved during copying. Distribute the verified disk image instead of uploading a bare app directory.

## Smoke test with an isolated library

From the repository root, verify that the embedded services start, read their packaged assets, handle a temporary task and stop cleanly. The upgrade probe uses the original public Git revision and needs a full clone. The optional Dock probe requires a Mac GUI session.

```sh
"$ATLAS_PYTHON" -B checks/macos-smoke.py "$out/Атлас.app" --upgrade
"$ATLAS_PYTHON" -B checks/macos-smoke.py "$out/Атлас.app" --dock
```

For a manual check, launch the built executable directly with a fresh temporary state directory. This uses a random loopback port, in-memory website data, and the testing profile. Keep test credentials and invitations separate from real accounts.

```sh
state=$(mktemp -d)
ATLAS_TESTING=1 ATLAS_STATE_DIR="$state" "$out/Атлас.app/Contents/MacOS/Atlas"
```

Complete setup in the temporary profile. Open the library, import a test HTML file with Command-O, and return with Command-1. Confirm that two-finger gestures pan the canvas while browser history gestures remain available in the library. Change the language twice and verify menu shortcuts, labels, and tooltips. Quit Atlas and restart with the same test state to verify persistence. Then check the distribution files.

```sh
codesign --verify --deep --strict "$out/Атлас.app"
codesign --verify "$out/Atlas.dmg"
hdiutil verify "$out/Atlas.dmg"
```

The custom URLs `atlas://invite#…` and `atlas://frame#…` route to the local viewer. Their payload stays in the URL fragment. Treat invitation links as confidential. Do not paste them into logs, bug reports, or screenshots. When testing several installed versions, the OS may send a custom URL to another registered copy.
