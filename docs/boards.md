# From HTML to a decision

[Atlas](../README.md) runs self-contained HTML in a live, zoomable workspace. Use the Mac app for a shared library, conversations and versions. Open [the standalone example](../examples/live.html) in a browser to explore the canvas offline.

## Home and the library

Complete [first-run setup](first-run.md) on a fresh Mac. Open **Three live tools** to run a notebook, stopwatch and estimate. **New project** starts an empty canvas. **Import** opens files, a folder, a project archive or an invitation.

The dashboard shows your projects, recent screens and a summary of incoming activity and tasks. **Customize** controls which sections appear. Hide preview contents before sharing your screen. Pin frequently used projects or choose the cover from their **•••** menu. Closing a project tab on the dashboard leaves its files in the library.

![Project grid with a shared project, recent screens and a task summary](images/hub-light.png)

- **Command-K** focuses search. Search for a project, screen, flow, section, control label, recent discussion or assistant task. Try a frame number like `#04`, a control ID like `#submit`, or the beginning of a task ID. Use the arrow keys to select a result and press Enter to open it. Type `/` to see commands for creating, importing, joining and opening settings. A matching frame takes you to its position on the canvas.
- **Projects** and **Artifacts** provide list and grid views. A canvas holds a collection of screens. A standalone artifact opens as an individual HTML document and can also become a screen in a canvas.
- **Inbox** separates new messages, permission requests and other activity. Two requests for the same question can appear together. Each assistant still has its own approval.
- **Discussions** opens the list of conversations. Filter by project or open a message to reply. Personal notes stay on your Mac. A shared copy shows the teammate's name when available.
- **Tasks** shows one row per question. Its badge counts unfinished questions across the library. Select **All** for recent history, **In progress** for open work or **Needs approval** for requests that need you. A row can show two assistants and their separate progress. Select a row to inspect it. Use **Open on canvas** to visit the linked screen, then **Back to task** to return.
- **Trash** supports restore, permanent deletion and emptying the trash. Emptying applies to the whole confirmed selection, even with a search active. Items added or restored after the confirmation opens are spared. Permanently deleting a built-in example clears the local draft and layout for that copy. The original HTML file and separate projects stay intact.

Search **Settings** by topic, such as “model”, “server” or “motion”. The sidebar groups settings for this Mac, assistants, connections and the selected project. Appearance options apply immediately. Check the named project and summary before you confirm permission changes.

Use **Settings → Appearance and controls** to choose English, Russian or system language. Pick light, dark or automatic appearance independently. Atlas changes the hub artwork, controls, icon and running Dock icon. Imported designs keep their original styles and content. User labels, comments and typed text stay in their original language.

## One project, three views

| Key | View | What stays available |
|---|---|---|
| `1` | Discussions | Project messages and threads, participants and assistants, A/B previews and the current vote |
| `2` | Canvas | Live HTML, the camera, pages, pin placement, comments, comparison and the element inspector |
| `3` | Tasks | Assistant progress, decisions on the reviewed revisions, history and controls for individual requests |

Use these keys outside text fields, dialogs and the player. Command-K opens discussion search inside a project. Switch views in the same window to preserve running frames, the selection and the chat draft. Returning to the library leaves the live page. Save work that exists only in a running prototype before leaving it.

Inside a project the three buttons switch views within that project. **All projects** in the project queue opens the library queue. Use the workspace menu in the upper left to reach other sections. **Back to projects** and Command-1 open Projects directly. The workspace menu also offers a return to the previous view, such as a question in Tasks or a conversation with a draft.

In **Discussions**, open **Versions** if the previews are folded. Use A, B or **Both** to focus the preview. **Attach A** and **Attach B** change the screen sent with your draft. Voting is separate. Pick a different screen from its title or use **Add to comparison**. These preview frames are inert. Open **Canvas** or the comparison to interact with the live HTML.

## Navigate without losing a working prototype

| Action | Result |
|---|---|
| Slide two fingers over the canvas or a preview | Move horizontally, vertically or diagonally at the current scale |
| Pinch or use Control with the wheel | Zoom around the pointer |
| Drag the background | Pan with a mouse |
| Press `C`, then click a control | Start a [pinned discussion](collaboration.md#discuss-a-screen) with your teammate or an assistant |
| Drag a frame by its heading | Move the frame. Use Undo to restore the previous layout |
| Click a frame in the sidebar | Focus it. Use the return arrow near the zoom control to restore the last view |
| Shift-click frames or sidebar entries | Build a selection. Compare two frames or discuss the selection |
| Run a preview | Interact with its HTML. Scroll inside the running frame |
| Expand a frame | Keep the current inputs and timers in the larger player |
| Escape | Return control to the canvas or close the active dialog |
| End or reset a live frame | Discard that session while leaving other frames running |

Use the wheel setting if you prefer a mouse wheel to zoom by default. Reduced motion can follow macOS or be set manually. A new gesture interrupts the current camera transition. At small scales Atlas substitutes thumbnails for full previews. Live sessions keep their own DOM state until ended or reloaded.

On **Canvas**, open **Boards** or press `⌘K` to search across projects. On wide windows the last eight open boards appear as tabs. Closing a tab leaves the project in your library. The canvas saves the page and view before switching. Each board loads its own live previews when you return.

**Pages** lists the board’s pages separately from the active page’s screens. Collapse either list, or press `⌘\\` to toggle the whole sidebar. Select **Page actions → Hide page** to hide an entry on this Mac. Open the page menu above the canvas and select a hidden page to bring it back. You can also search for screens on other pages.

Group screens into pages, flows and sections. Each page remembers its view. The player can switch screens across pages and follow links. Back follows the player's navigation history. The canvas retains its own camera.

### Inspect a control

Open **Properties** on a Mac. Pick an element in the preview or choose it in the element tree. Inspect its dimensions, typography, spacing, colors and HTML. Copy the code, discuss the element or ask an assistant to review it. **Copy frame link** includes the selected element when one is active. A teammate needs access to the project to open a shared link.

![Inspecting the Continue button, its frame hierarchy, computed styles and HTML](images/inspect.png)

## Report a problem

In **Settings → Diagnostics**, enable **Debug mode** on the affected Mac, reproduce the problem and expand the matching event. Atlas records technical fields locally, including timestamps, component names, error codes, frame locations and transfer positions. The journal keeps up to 400 events across restarts. Turning recording off stops new entries. Use **Clear log** to remove existing entries.

**Copy report** or **Download report** creates a report to review and share privately. **Preview for GitHub** shows a shorter excerpt. Opening the draft sends that excerpt to GitHub. Review the text and add reproduction steps before you publish. The repository is public. Do not include invitations, account data or private board content. Reports do not include raw exception messages or OS crash dumps.

## Import a project

Add a single HTML file, drop several onto an open canvas, or import a folder as a new project. A first file import on the starter canvas can replace the demonstration frames. Create a separate project to keep both.

By default, the file stem becomes the screen ID. Add `data-proto-goto` to connect screens. Links to unknown IDs appear as warnings. Keyboard users can activate linked controls with Enter or Space.

```html
<button data-proto-goto="review">Review address</button>
```

An ordinary folder import discovers HTML files. Add `screens.json` at its root for stable IDs, ordering, viewport dimensions and shared styles. Paths in the manifest start at the project root. URLs inside HTML and CSS are relative to the file that contains them.

```json
{
  "name": "Checkout",
  "pages": ["Delivery", "Review"],
  "screens": [
    {
      "id": "address",
      "file": "screens/address.html",
      "title": "Shipping address",
      "page": "Delivery",
      "flow": "New order",
      "section": "Customer",
      "width": 390,
      "height": 844
    },
    {
      "id": "review",
      "file": "screens/review.html",
      "title": "Review address",
      "page": "Review",
      "flow": "New order"
    }
  ],
  "css": ["styles/base.css"],
  "kits": {"Compact": "styles/compact.css"},
  "themes": {"Night": "styles/night.css"}
}
```

The style entries are optional. Provide the referenced files or remove those entries. Atlas applies shared styles after the document's own styles. For individual files you can set `artifact-id`, `artifact-flow`, `artifact-section`, `artifact-title` and `artifact-url` metadata. See the [example workspace](../workspace/screens.json).

Include styles, images, fonts and classic scripts in the folder, or embed resources as data URLs. Live screens use isolated frames. Plan for offline content. Remote dependencies, nested frames and server form submission are unsupported. Importing an application that needs its original backend will not reproduce that backend.

## Review and recover

**Create variant** places an independent copy beside its source. Run both or open **Compare variants**. Each pane maintains its own history, inputs and expanded view. A primary variant receives prototype transitions aimed at its source. The original remains selectable.

In a shared project, use the [project decision rules](collaboration.md#choose-a-version-and-hand-it-off) before changing the primary variant or requesting code. In a personal project, use [MCP review comments](local-bridge.md#review-a-specific-canvas) to send a proposal through a trusted local client.

**Remove from canvas** asks for confirmation if the frame is running. Use **Undo** immediately or open **Board → Removed screens** to restore a variant later. A connected folder retains its source file. Selecting or clearing the canvas for MCP review leaves the variant and its removal history intact.

A notebook autosaves its text per canvas and screen. Wait for **Saved** before closing a tab. When two windows make overlapping changes, compare the two texts before choosing which one to keep. Arbitrary live HTML may store inputs only in that session.

| What to keep | Use |
|---|---|
| A named checkpoint | Version history. Inspect changes, compare with the current project or restore a separate copy |
| A portable presentation | Download HTML for presentation. Includes the visible screens, needed resources and layout. Inspect the result before sharing |
| An editable project | Export the whole project as `.atlas.json`. Includes project resources, layout, versions, comments and saved notes. Import creates a new copy |
| An active shared workspace | A paired [collaboration project](collaboration.md). Chat, assistant records and device permissions stay in Atlas |

A project export can contain private text and code. Neither export carries live browser execution state or a full backup of a collaboration session. See [backups](macos.md#update-and-rollback) before moving to another Mac.
