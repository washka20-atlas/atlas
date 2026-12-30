<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="ui/atlas-dark.png">
    <img alt="" src="ui/atlas-light.png" width="100">
  </picture>
</p>

<h1 align="center">Atlas</h1>
<p align="center"><strong>Try an interface before you change the code.</strong></p>
<p align="center">
  Run HTML prototypes on a shared canvas. Get a second opinion from a teammate or two AI models.<br>
  Keep the decision attached to the screen you actually tested.
</p>

<p align="center">
  <a href="https://github.com/washka20-atlas/atlas/actions/workflows/ci.yml"><img alt="Atlas CI" src="https://github.com/washka20-atlas/atlas/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/washka20-atlas/atlas/releases/latest">Download Atlas</a> ·
  <a href="docs/macos.md">Install on Mac</a> ·
  <a href="docs/first-run.md">First run</a> ·
  <a href="docs/boards.md">Build a canvas</a> ·
  <a href="docs/collaboration.md">Invite a teammate</a> ·
  <a href="docs/linux.md">Self-host</a>
</p>

<p align="center">
  <a href="https://github.com/orgs/washka20-atlas/projects/1/views/1">Roadmap</a> ·
  <a href="https://github.com/orgs/washka20-atlas/projects/1/views/3">Task board</a> ·
  <a href="https://github.com/orgs/washka20-atlas/projects/1/views/9">By component</a> ·
  <a href="https://github.com/orgs/washka20-atlas/projects/1/views/8">Plugin catalog</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hub-dark.png">
  <img src="docs/images/hub-light.png" alt="Atlas dashboard with the shared Pulse project, live tools, recent screens and assistant tasks" width="100%">
</picture>

[Plugin source](https://github.com/washka20-atlas/atlas-plugins) · [Plugin SDK](https://github.com/washka20-atlas/atlas-plugin-sdk) · [Catalog publisher](https://github.com/washka20-atlas/atlas-catalog)

## Start with a working screen

**Try it in a browser.** [Download the source](https://github.com/washka20-atlas/atlas/archive/refs/heads/main.zip), unzip it and open [examples/live.html](examples/live.html) in a browser. Run the stopwatch, change the quantity in the estimate, then return to the stopwatch. Both screens keep their state. The offline viewer needs no account, server or build step.

**Work on a Mac.** Choose the disk image for Apple silicon or Intel on the [latest stable release](https://github.com/washka20-atlas/atlas/releases/latest) for macOS 14 and later. Drag Atlas to Applications, eject the disk image and open the installed copy. These builds are ad hoc signed and have no Apple notarization. See [installation and source builds](docs/macos.md).

**Get started in 0.5.1.** Choose **Create board** or **Open HTML**. Atlas downloads the required plugins and shared files from GitHub. Use **All plugins** to install, turn off or remove tools. Your projects stay on this Mac.

**Stay up to date.** Starting with 0.2.0, Atlas checks the [latest stable release](https://github.com/washka20-atlas/atlas/releases/latest). From 0.4.3, you can also opt in to signed beta releases in **Settings → Updates**. Preview the changes, save your work and choose when to restart. The update button stays visible until you install the release. [How updates work](docs/updates.md)

**First launch.** Pick **On this Mac** and **Skip AI for now** to try Atlas with no account or server. In the [five-step tutorial](docs/first-run.md), you compare two labels for the same button, leave a pin and record a decision. A teammate and both assistant replies are simulated in this lesson.

**Bring your own project.** Drop an HTML file onto the canvas or import a folder with CSS, scripts and images. For a clickable flow, link two HTML files with a screen ID.

```html
<!-- checkout.html -->
<button data-proto-goto="confirmation">Place order</button>
```

```html
<!-- confirmation.html -->
<h1>Order received</h1>
<button data-proto-goto="checkout">Edit order</button>
```

## What happens when two people disagree?

Imagine an address form that suggests a correction. One reviewer wants to keep the value the customer typed. The other wants to show both options.

From the sidebar, **Discussions** and **Tasks** show the whole library. Pick a question to open its conversation or follow **Open on canvas** to the referenced screen. **Back to projects** always opens the project list. Use the workspace menu to return to the last view. The project label tells you whether a reply stays on this Mac or appears in the shared copy.

Within a project, switch between **Discussions** (`1`), **Canvas** (`2`) and **Tasks** (`3`) without reloading the prototype. Your draft, camera and the text entered in a live frame stay in place.

1. **Run both versions.** Create a variant, Shift-select the two frames and compare them live. Each side keeps its own inputs and navigation.
2. **Ask about one element.** Press `C`, click the submit button and write your comment. Mention one or two assistants with `@` or choose **Ask assistant**. Read their replies at the pin.
3. **Choose the review format.** Ask one assistant, collect two independent opinions, or request a joint answer. Both models must approve the same draft for Atlas to mark it as agreed. You can reopen their original answers.
4. **Decide what ships.** Choose the primary variant. A separate approval controls source changes. The model prepares a local comparison and a patch for review. Your working tree stays untouched.

![Two assistants agree on how to show missing data while the reviewers compare two versions of the chart](docs/images/review.png)

*The interface above is running against two isolated profiles and local test models. Responses are fixtures.*

## Watch a variant take shape

A pin keeps the discussion, the requested change and the vote together. Choose **Side-by-side variant** to keep the original and create a second screen. **Edit and feedback** sends the same starting point to two assistants. One edits a screen and the other reviews the original. Use **Swap roles** before approving the request to change who writes.

![Two test assistants working on the same pinned discussion, with a script-free preview beside the original](docs/images/live-canvas.png)

The helper markers show the actual target and stage of work. For a streaming HTTP connection, a script-free draft appears on the Mac running the writer. Both people see progress and can test the finished screen. For an answer without changes, pick **Reply only**.

Choose **Edit in place** to replace one screen. Review the request first. Atlas keeps a checkpoint and offers **Before and after** and **Restore original**. Update both Macs for in-place editing in a shared project. [See the complete workflow](docs/collaboration.md#discuss-a-screen).

For personal projects, [automatic backups](docs/macos.md#personal-project-backups) are opt-in. You can also save a copy manually and restore it as a new project.

## Share only the project you choose

Atlas creates a shared copy for one owner and one guest. Each person keeps a local library, camera, model accounts and permissions. A viewer can inspect the project. An editor can also discuss and change it.

| You need | Choose | Availability |
|---|---|---|
| A private workspace | Local | No connection required for the canvas |
| Two Macs on a reachable private network | Direct | Both apps must be open together to exchange updates |
| A quick test from different networks | Internet trial | Both people opt in to iroh discovery and relays. No static IP or port setup |
| Work across time zones | Self-hosted relay | A Linux service stores encrypted changes for the next connection |

The trial uses public infrastructure intended for [development and testing](https://docs.iroh.computer/add-a-relay). Network operators can observe connection metadata. For sustained work, use the [Linux installation guide](docs/linux.md). It covers Docker Compose and native systemd, with bundled Caddy or an existing HTTPS proxy.

Read [the latency measurements](docs/measurements.md) for all three routes on one machine, including the limits of that test.

## Use the assistants you already have

Connect a supported subscription CLI, an OpenAI-compatible endpoint, Anthropic Messages or local Ollama. [Select a model](docs/providers.md#choose-a-model) from the list for your connection. Any assistant that supports a local process or stdio MCP can use the [task interface](docs/team-tools.md). Each assistant runs through its owner's Mac. The Linux service has no model credentials or shell access to either computer.

Ordinary chat leaves models idle unless you enable automatic participation in a particular thread. Review the context before sending. A joint answer can use up to five calls. Each owner controls what may leave the device, who can ask, and how many calls can run.

| Guide | What it covers |
|---|---|
| [First launch](docs/first-run.md) | Set up by hand or with an assistant, finish the lesson and resume work |
| [Canvas and file format](docs/boards.md) | Trackpad gestures, live frames, linking, version history, imports and exports |
| [Working together](docs/collaboration.md) | Pairing, encrypted delivery, offline work, conflicts and approval rules |
| [Model setup](docs/providers.md) | Provider connections, permissions, limits and code proposals |
| [Task CLI and MCP](docs/team-tools.md) | Give an assistant access to one task with an expiring grant |
| [Local workspace bridge](docs/local-bridge.md) | Manage a folder of prototypes or a trusted personal library |
| [Signed updates](docs/updates.md) | Release notes, background checks, installation and publishing |
| [Build and test](docs/development.md) | Reproduce checks, measure performance and package the app |
| [Relay protocol](server/PROTOCOL.md) | HTTP, WebSocket events and recovery semantics |

Atlas offers English, Russian and system language settings. Light, dark and automatic appearance are independent of your prototypes' own styles.
