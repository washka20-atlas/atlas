# Build and test Atlas

Start with a clean clone of [washka20-atlas/atlas](https://github.com/washka20-atlas/atlas). The Mac app includes the necessary runtimes for everyday use. These instructions are for development and verification.

## Project map

| Path | Responsibility |
|---|---|
| [index.html](../index.html) | Canvas, preview isolation, camera, player and export template |
| [library.js](../library.js), [ui/hub.js](../ui/hub.js) | Library, dashboard, search, pins and recent screens |
| [ui/setup.js](../ui/setup.js), [ui/setup-lesson.js](../ui/setup-lesson.js), [macOS/onboarding.py](../macOS/onboarding.py) | Local first-run state, tutorial and one-use setup requests |
| [ui/workspace.js](../ui/workspace.js), [ui/chat.js](../ui/chat.js), [ui/tasks.js](../ui/tasks.js) | Shared view state, discussions, project reviews and votes |
| [macOS/main.swift](../macOS/main.swift) | AppKit, WKWebView, native menus, theme, notifications and links |
| [macOS/Updates.swift](../macOS/Updates.swift), [ui/updates.js](../ui/updates.js) | Signed release discovery, update status and installation |
| [macOS/host.py](../macOS/host.py) | Loopback API and local assets |
| [ui/live.js](../ui/live.js), [ui/mentions.js](../ui/mentions.js), [macOS/threads.py](../macOS/threads.py) | Pinned discussions, mention selection and paginated replies |
| [ui/activity.js](../ui/activity.js), [macOS/live_activity.py](../macOS/live_activity.py) | Target markers, consent checks and bounded in-memory draft previews |
| [macOS/backups.py](../macOS/backups.py), [macOS/projects.py](../macOS/projects.py) | Changes since the last local backup, retention, private restore and portable version archives |
| [macOS/collaboration.py](../macOS/collaboration.py), [team_sync.py](../macOS/team_sync.py) | Sharing, access checks, outbox, delivery and replay |
| [macOS/team_jobs.py](../macOS/team_jobs.py), [team_executor.py](../macOS/team_executor.py) | Approval, dispatch, context and results |
| [server/](../server/) | Go relay, storage and local administrative commands |
| [internet/](../internet/) | Optional Rust transport for the internet trial |
| [deploy/](../deploy/) | Verified Linux archives and installation lifecycle |
| [checks/](../checks/) | Application, protocol, browser and packaging checks |

## Prepare a development checkout

Use Python 3.13, Node.js 24 LTS or later, Go 1.26 or later, Rust 1.91 or later with Cargo, Git and a native C compiler. Use macOS with Xcode Command Line Tools for the native app. The following commands run from the repository root in Bash or Zsh.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
npm ci --ignore-scripts
npx --no-install playwright install chromium webkit
work=$(mktemp -d)
export ATLAS_RELAY_BINARY="$work/atlas-sync"
export CARGO_TARGET_DIR="$work/cargo"
export ATLAS_INTERNET_BINARY="$CARGO_TARGET_DIR/release/atlas-internet"
go -C server build -mod=readonly -o "$ATLAS_RELAY_BINARY" ./cmd/atlas-sync
cargo build --locked --release --manifest-path internet/Cargo.toml
```

Linux CI uses Playwright's `install --with-deps` on disposable runners. Review the system packages before using that option on a development machine. On Intel macOS, use the [portable toolchain](macos.md#build-from-a-trusted-checkout) when a native Python wheel is unavailable.

### Open a temporary development library

```sh
ATLAS_TESTING=1 python -B macOS/host.py --root "$PWD" --state "$work/profile" --port 0
```

Open the printed loopback origin with `/library.html`. Leave standard input open during the session. Closing the pipe stops the service. In development the catalog is refreshed in the checkout. The desktop bundle normally uses the user profile instead.

Use only synthetic projects and local fixtures for this mode. Test profiles store a disposable wrapping key on disk instead of using Keychain. The test switch isolates the trial transport from public discovery. It does not block all outbound API requests. Do not configure production credentials or real assistants in a test profile.

## Run checks

These commands assume the environment above, including both helper paths. No paid model calls are required.

```sh
go -C server test -mod=readonly -race -count=1 -cover ./...
cargo test --locked --release --manifest-path internet/Cargo.toml
ATLAS_TESTING=1 python -B -m unittest discover -s checks -p 'test_*.py' -v
python -B check_bridge.py
python -B check_library_mcp.py
python -B checks/pages.py
ATLAS_TESTING=1 ATLAS_ENGINE=webkit ATLAS_SHOTS="$work/webkit" python -B checks/suite.py
ATLAS_TESTING=1 ATLAS_ENGINE=chromium ATLAS_SHOTS="$work/chromium" python -B checks/suite.py
```

A focused browser run accepts one or more suite names, for example `ATLAS_TESTING=1 python -B checks/suite.py team invite conflicts`. The internet cases require `ATLAS_INTERNET_BINARY`. They use actual local endpoints and keep discovery off. Run `python -B -m unittest checks.test_iroh_recovery` with both helper binaries set to exercise interrupted downloads, slow uploads, manual reconnect, pin errors and revocation on isolated profiles. The gesture tests generate input events and inspect camera transforms and browser frame timings for 3, 32 and 100 screens. Also try a physical trackpad and check scroll momentum before a public launch.

Run `ATLAS_TESTING=1 python -B checks/suite.py retention library-memory` to check preview lifetime and the size of the library index. The test runs 18 cycles across six widths, checks camera movement and live form state, and verifies that hidden views release preview documents. The canvas can reuse up to 1,048,576 pixels of completed thumbnails between views (4 MiB of raw RGBA data). The limit covers cached thumbnails. Browser surfaces, the local service and live prototypes have their own memory costs. A separate native measurement is needed for the total footprint.

Run `ATLAS_TESTING=1 python -B checks/suite.py live-canvas thread-mentions backups` with the relay and browser variables above. Both clients use disposable libraries, local endpoints and scripted model replies. The flow covers a real relay, one writer and one reviewer, task tracking, voting, a reload and screen-level recovery. Browser checks do not require a paid model or an external server.

The packaged upgrade check reopens databases written by the public 0.3.0, 0.4.0, 0.4.1 and 0.4.2 hosts. It checks version authors, pins, replies, manual recovery, a round trip through the previous writer and another restart. Use a full Git checkout with the published history available.

To reproduce the first-run and collaboration path, run `ATLAS_TESTING=1 python -B checks/suite.py setup lesson workspace tasks journey model-picker` with the helper paths configured above. The setup and tutorial checks start with empty profiles. The workspace check follows an invitation, a rejection, a replacement link, a restart during setup, a live form edit, two isolated assistants and a vote on the same pair of screens. Fixtures use loopback HTTP services. Set `ATLAS_SHOTS` to a private output directory to collect screenshots.

### Refresh the portable viewer

Start in a clean tree. The first command embeds [the English dictionary](../ui/english.json) and [the language module](../ui/locale.js) in the template. The next packs the interactive example.

```sh
python -B ui/locale.py
python -B bridge.py --project examples/screens pack examples/live.html
python -B catalog.py
git diff --check
```

Commit matching changes to the template and example. The local `library-data.js` catalog is generated and ignored. Only the exact built-in samples receive translated demo content. If you change those sources, update the corresponding `sampleStamps` in the template and rerun the `locale` checks. They protect renamed or modified user projects from translation.

The desktop UI bundles [Onest](../ui/Onest.LICENSE) and icons from [Lucide](../ui/Lucide.LICENSE). The app icon sources are [light](../macOS/icon.svg) and [dark](../macOS/icon-dark.svg). To regenerate packaged variants on a Mac with `rsvg-convert` and `iconutil`, run `macOS/icons.sh`.

### Measure delivery

```sh
ATLAS_TESTING=1 python -B checks/latency.py --output "$work/latency.json"
```

The benchmark copies the selected sources and binaries to a temporary directory. It records a fingerprint, runs a private project and three two-profile routes, and reports elapsed milliseconds. Inspect `source_changed_during_run`. Each shared route sends 40 short messages in alternating directions, transfers 20 HTML files of 1 MiB and checks an offline restart for duplicate delivery.

The clock starts at the simulated Enter key. Local and remote commit times are first observations from a read-only database probe. A drained outbox is a delivery acknowledgment. The visible time requires the message to pass a viewport hit test after two animation frames, so it includes browser automation and frame scheduling. The file test runs with browsers closed. See [the recorded sample](measurements.md) for a reproducible baseline and its limits.

## Packages and continuous integration

[GitHub Actions](../.github/workflows/ci.yml) runs on pushes, pull requests and manual dispatch. The workflow tests Go with race detection, exercises the Linux archives, builds the optional transport, checks local tools and browser scenarios, and produces two macOS disk images. The macOS smoke check includes a fresh synthetic upgrade from the original application. The GUI-only checks run separately on a Mac.

- [macOS builds and isolated smoke checks](macos.md)
- [Linux archives, installation, backup and recovery](linux.md)
- [Build and sign stable update feeds](updates.md#publish-a-release)
- [Current CI runs and short-lived artifacts](https://github.com/washka20-atlas/atlas/actions/workflows/ci.yml)

The Linux lifecycle smoke test installs and stops system services on a disposable runner. It is intentionally restricted to GitHub-hosted Linux machines. Use `make doctor` for a local preflight and follow the installation guide on a dedicated host.
