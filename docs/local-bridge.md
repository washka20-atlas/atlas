# A local workspace for scripts and MCP clients

This guide is for a trusted development process on your own Mac. For a shared project or a client that should see only one task, use the [task tools](team-tools.md). The workspace integration described here can also access unlinked personal projects.

## Use a directory as the source

Install Python 3.11 or later on macOS or Linux and open the repository root. Start small in a disposable directory. This example creates two files, connects them and exports a portable board.

```sh
work=$(mktemp -d)
project="$work/example"
python3 bridge.py --project "$project" init --name "Review"
printf '%s\n' '<title>Address</title><button data-proto-goto="review">Continue</button>' > "$work/address.html"
printf '%s\n' '<title>Review</title><h1>Ready</h1>' > "$work/review.html"
python3 bridge.py --project "$project" add "$work/address.html" --id address --flow Delivery
python3 bridge.py --project "$project" add "$work/review.html" --id review --flow Delivery
python3 bridge.py --project "$project" list
python3 bridge.py --project "$project" links
python3 bridge.py --project "$project" check
python3 bridge.py --project "$project" pack "$work/demo.html"
```

Open `demo.html` in a browser. Keep the output outside the project folder. Without `--project`, the CLI uses the bundled [workspace](../workspace/screens.json). You can also edit the registered files directly. The [manifest guide](boards.md#import-a-project) covers IDs, page order, styles and assets.

### Connect a browser tab

In Chrome or Edge, open the offline canvas and choose **Board → Connect a folder…**. Select a directory with `screens.json` and review the browser's read/write request. Use a single connected tab as the active view. Atlas checks that folder roughly every 2.3 seconds while the tab is visible. HTML added through the connected tab goes into `incoming/`.

```sh
python3 bridge.py --project "$project" focus address
python3 bridge.py --project "$project" play review
python3 bridge.py --project "$project" fit
python3 bridge.py --project "$project" status
```

The commands update `canvas-command.json`. Let the tab receive one command before sending the next. The current view is written to `canvas-view.json`. It includes the selected screen, camera, layout, prototype, active inline frame and running frame IDs. Keep this local state out of version control.

On a Mac with Atlas installed, `python3 bridge.py browser` reports the local library, sample and workspace URLs and can start the app. It checks the current user's Applications directory and then the system Applications directory. The assigned loopback port can change. Do not expose this endpoint on a public interface.

## Connect a trusted local MCP client

[Подключение через atlas.tools, режимы, команды SDK, правка и отмена](mcp-sdk.md)

Run [mcp.py](../mcp.py) over stdio. Pass the absolute path of the folder where you want the file tools to work. Use an MCP client with the initialization handshake, for example one supporting `2025-11-25`.

```json
{
  "command": "/absolute/path/to/python3",
  "args": ["/absolute/path/to/atlas/mcp.py", "/absolute/path/to/workspace"]
}
```

| Tool | Purpose |
|---|---|
| `list_screens`, `graph` | Inspect screen metadata and links, including missing targets |
| `read_screen` | Read HTML and its SHA-256 digest |
| `put_screen` | Create a screen or edit with the current `expected_sha256` |
| `get_view` | Read the last view written by the connected tab |
| `export_html` | Write a portable board in the adjacent `exports/` folder |
| `get_browser_url` | Read loopback URLs only when the Mac app is already running |

Directory reads, writes and exports work independently of the browser. The process also includes library and review tools. Only grant it to a client you trust with those operations.

## Work with the personal library

The local library tools operate on saved personal boards, including unlinked ones. They exclude the trash, packaged disk samples and the separate shared-project store.

1. Find the board using `library_list` with an optional `query`. Check the returned `board_id` before opening a file. Combine the URL's origin with `path`.
2. Call `library_read` with the ID to inspect screens, hashes, comments, notes, selection and current revision. Supply `screen_id` to read a specific screen's HTML.
3. For a new board, pass `title` and `screens` to `library_create`. To add screens, use `library_append` with `board_id`, the current `revision` and `screens`. A screen can use inline HTML or a relative `workspace_file`. Duplicate IDs reject the batch.
4. Use `library_rename` with the ID, revision and new title. Use `library_variant` with the ID, revision, `screen_id`, `expected_sha256` and `action`. The `create` action makes a copy. The `edit` action requires HTML and targets an existing variant.

```json
{
  "title": "Orders",
  "screens": [
    {"id": "list", "title": "Orders", "width": 390, "height": 844, "html": "<h1>Orders</h1>"}
  ]
}
```

Existing board changes create backup versions. If a revision or hash is stale, reread the source and compare changes before preparing another write.

## Review a specific canvas

Choose **Select for MCP** in a personal project to point the review tools at this canvas and its selected screen. The client can already use its separate library tools. Select **Clear MCP selection** to clear the review target. Open **Comments**, choose **Add comment**, click an element and describe the problem. The pin takes you back to the comment. The review selection persists until you clear it or choose another canvas. Clearing the selection leaves comments, screen variants and existing library access unchanged.

`get_review_context` retrieves the selected board and its comments from the local database, even if Atlas is closed. Check the board and screen IDs, file, selector, point, label, revision and source SHA-256. **Show element** locates the control or reports that it no longer exists.

1. Read the selected screen using `read_board_screen`. Create an independent proposal with `create_screen_variant` using its current hash. Update the copy with `edit_screen_variant`.
2. Submit `mark_comment_ready` with the selected `board_id`, `note_id` and comment `revision`. Include `variant_id`, `expected_sha256` and a short `summary` to pin the proposed version.
3. Open the comparison from the comment. Accept it or return it with a reason. The MCP client can read the outcome and revision. If a resource changes later, the original approval still refers to the saved version.

Disconnecting the review selection keeps comments and history. It does not revoke a trusted process's separate library access. To stop that access, disable or remove `atlas.tools`, or disconnect the MCP server in the client.
