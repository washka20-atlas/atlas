# Update Atlas on macOS

Starting with Atlas 0.2.0, the installed Mac application checks [stable releases on GitHub](https://github.com/washka20-atlas/atlas/releases/latest). Earlier builds need a [manual installation](macos.md#install-from-a-disk-image) once. Choose the correct disk image for your Mac and replace your existing copy to avoid duplicate apps.

## Check, review and install

1. Open **Atlas → Check for Updates…** or **Settings → Updates**. On a new installation, Atlas also checks automatically. When enabled, it checks again every 12 hours while running or on a later launch when due. Turn off **Automatic checks** to use manual checks only.
2. When a newer compatible build is available, **Update** appears on the dashboard and in project windows. Click it to review the old and new versions and the release notes. Closing the window, switching projects or going offline leaves the button available.
3. Save unsaved work, including any text held only in a live prototype. Choose **Continue to installation** and confirm the update in the native Sparkle window. Authentication may be required for a protected installation folder. Atlas restarts to finish.
4. After the new version launches, the update button clears. Open **What’s New** to read the changes. The installed release notes remain available offline.

If Atlas is running from a read-only disk image, quit the application, copy it into Applications, eject the image and launch the installed copy. If the check reports an unverified release, avoid installing it and retry later. The [backup and rollback instructions](macos.md#update-and-rollback) cover manual replacement.

## Try a beta release

Starting with 0.4.3, open **Settings → Updates → Get beta releases**. Each Mac opts in separately. The switch is off by default. With automatic checks enabled, Atlas checks immediately. In manual mode use **Check for updates**. Back up important work before installing. The **Beta** button and **Install beta…** prompt distinguish a preview from a stable release.

When you turn this off, Atlas forgets the pending beta and resumes stable checks. Your installed version stays in place. If it is a beta, the next stable update must have a higher build number and a version at least as recent. No downgrade or silent install takes place.

## What gets downloaded

The native updater fetches the CPU-specific [latest release asset](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases), `atlas-arm64.xml` or `atlas-x86_64.xml`. Each feed is a signed Sparkle appcast with the version, build, minimum OS, release notes and signed DMG reference. GitHub handles these requests and sees normal network metadata. A check does not send project files, chat messages or assistant credentials. Automatic downloads and automatic installation are disabled.

The same [release notes file](../macOS/ReleaseNotes.json) supplies both in-app languages and the English GitHub description. The Mac app displays plain text. A post-publication edit to the GitHub description cannot modify an already signed feed or the installed offline copy.

With beta releases enabled, Atlas also reads the [public GitHub release list](https://docs.github.com/en/rest/releases/releases#list-releases) without signing in. A preview must be newer than the installed and published stable versions, have a numeric tag like `v0.5.0`, carry GitHub’s prerelease flag, and include both the signed feed and disk image for this Mac. A draft or a DMG by itself never triggers an update. An unavailable release list falls back to the stable check and shows a notice.

Atlas requires a signed feed for its bundle ID, validates the CPU-specific download path and asks [Sparkle](https://sparkle-project.org/documentation/publishing/) to verify the archive before extraction. It selects newer build numbers and rejects a lower marketing version. A cached update notice can survive a failed check. Installation checks the signed release again.

Keep the original `washka20/atlas` path available as a GitHub redirect. Existing Atlas clients require this exact path in the signed DMG enclosure. New builds use `washka20-atlas/atlas` for feeds, release pages and component downloads. Before publishing, verify that both paths still serve the same signed files.

The update key authenticates releases to an installed copy. First-install trust still depends on how you obtained the app. These builds have ad hoc code signatures and no Apple notarization. See [Apple’s guidance for opening apps](https://support.apple.com/en-us/102445).

## Test on a release Mac

Use a private Mac session with a GUI, command-line developer tools, a checkout and a [development environment](development.md). These checks use throwaway signing keys and loopback servers. The second test installs and relaunches a temporary fixture with its own bundle identifier. It leaves installed copies of Atlas alone.

```sh
work=$(mktemp -d /private/tmp/atlas-check.XXXXXXXX)
macOS/sparkle.sh "$work/sparkle"
export ATLAS_TESTING=1 TMPDIR="$work"
export ATLAS_PYTHON="$(command -v python3)"
"$ATLAS_PYTHON" -B checks/feed-probe.py "$work/sparkle"
bash checks/sparkle-upgrade.sh "$work/sparkle"
```

Delete the temporary test directory after verification. The browser case `updates` tests the indicator, preferences and error states with a stand-in for the native message handler. The Mac probe exercises the real signed feed parser and verifies that a tampered feed and a release for the other CPU are rejected.

## Publish a release

Only a release maintainer with access to the project’s signing account can sign production feeds. The private key belongs in the release Mac’s Keychain under `local.artifactcanvas.Atlas.release`. Keep a protected backup under your normal signing-key policy. Never commit or print the private key. Build workers need only the public key. If you maintain a fork, use a distinct application identifier, Keychain account, update key, download path and feed URLs before distributing it.

1. Increase `CFBundleVersion` and `CFBundleShortVersionString` in [Info.plist](../macOS/Info.plist). Update [ReleaseNotes.json](../macOS/ReleaseNotes.json) in both languages and keep package metadata and Linux release inputs aligned.
2. Test the exact commit and wait for every [CI job](https://github.com/washka20-atlas/atlas/actions/workflows/ci.yml) to pass. Retain the SHA, architecture and checksums for both disk images. Include the two Linux archives from that run.
3. Place the verified images in a private staging directory. Name them `Atlas-VERSION-macOS-arm64.dmg` and `Atlas-VERSION-macOS-x86_64.dmg` using the new numeric version. Copy the matching `Atlas-desktop-VERSION-macOS-ARCH.tar.gz` and `Atlas-team-VERSION-macOS-ARCH.tar.gz` next to each image. The hashes in each app are specific to its archives. From the clean checkout of the tested commit, run the following command on the signing Mac.

```sh
python3 -B macOS/release_feed.py "$staging"
```

4. The tool mounts each image read-only and checks the application signature, bundled update framework, application metadata, public key, CPU, UI assets and release notes. It signs each DMG reference and both appcasts with Sparkle’s `sign_update`. The tool creates `release.md` and the two signed XML files. It does not publish them.
5. Prepare a GitHub **draft** for tag `vVERSION` on the verified SHA. Use `release.md` as the description. Attach both images, both pairs of component archives, both signed feeds, both Linux archives and a SHA-256 manifest. Verify the uploaded files before making the draft the latest stable release.
6. Confirm both latest-feed URLs and verify signatures on the downloaded files. Keep previously published assets immutable. Use a new version and build number for a correction.

For a public beta, use the same release metadata and signatures. After local checks pass, you can publish the tested architecture with its feed and both components while CI runs. Wait for every CI job on the exact tag before promoting it to stable. Mark it as a GitHub prerelease and leave the latest stable release unchanged. Publish a new version and build number for a different binary. If a tested beta becomes stable without changes, promote that same release.

A commit, a CI artifact or an unsigned GitHub post by itself cannot deliver an in-app update. Only the release with its verified feed can do that.
