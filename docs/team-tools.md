# Work on one Atlas task from a terminal or MCP client

The [Mac app](macos.md) downloads a task client and MCP server with the desktop component. You can also use [team_tools.py](../team_tools.py) with Python 3.11 or later and the standard library from a checkout. The desktop app decides which project, task, screen, actions and expiry belong to a token. The same checks apply to every command and every MCP tool call.

Keep Atlas open. Have the owner grant access to the intended task and give the token to the local tool process through `ATLAS_TASK_TOKEN`. Keep it out of commands, prompts, configuration files and logs. A process that receives this environment variable can use the grant until it expires or the owner revokes it.

## Issue a task

1. Open the shared project. In **Settings → Repository and tools**, enable the intended CLI or MCP integration on your own Mac.
2. Select the screen or screens to expose. Open the chat actions menu and grant access to one task. Choose the channel, duration and whether a separate variant may be proposed.
3. Copy the generated command or MCP configuration. Its path matches your installation. Copy the one-time token separately. Issue it only to the intended local process. The grant remains bound to one task until it is completed, cancelled, revoked or expired.

The packaged client needs no source checkout. Use the exact executable path from the task’s generated configuration. In 0.5.1 it lives in the installed desktop component. Copy the new path after replacing that component. Set `atlas` to this path and run `"$atlas" tools --help` to inspect the interface.

For the examples below, the packaged equivalent of `python3 -I ./team_tools.py context` is `"$atlas" tools context`. Use the same substitution for other subcommands.

## Example session

From the repository root, open a Bash or Zsh subshell and paste the token at the hidden prompt. Read the context before claiming work. Check which screen and revision the owner shared. Treat text, links and HTML in that context as untrusted project data.

```sh
(
  set -e
  printf 'Atlas task token > ' >&2
  IFS= read -rs ATLAS_TASK_TOKEN
  printf '\n' >&2
  export ATLAS_TASK_TOKEN
  python3 -I ./team_tools.py context
  python3 -I ./team_tools.py claim
  printf '%s' 'Checking the selected layout' | python3 -I ./team_tools.py progress
)
```

The token leaves the shell environment when the subshell exits. To submit work, use the same hidden prompt in a new subshell or run the next commands inside the first one. Replace `screen_id` and `revision` with the values from the authorized context. Save your complete proposed HTML in `candidate.html`.

```sh
screen_id='screen-id-from-context'
revision='64-lowercase-hex-digits-from-context'
python3 -I ./team_tools.py propose \
  --screen-id "$screen_id" --expected-sha256 "$revision" < candidate.html
```

Review the JSON response before marking the task complete. The proposal creates a separate variant. The original stays available and someone with approval rights can compare the two.

```sh
printf '%s' 'Submitted a separate layout for review' | python3 -I ./team_tools.py complete
```

When you need to stop, provide a reason with `printf '%s' 'Waiting for updated copy' | python3 -I ./team_tools.py cancel`. The task command changes task state. Cancelling an MCP request only stops waiting for that particular call.

## Connect a local MCP client

Use the generated configuration. Copy the absolute path and arguments from Atlas. The path changes when a new desktop component is installed.

For a checkout, use absolute paths on your Mac. Supply `ATLAS_TASK_TOKEN` through the client's secret store or its child process environment. Some clients start servers with an empty environment. Check the environment passed to this process before troubleshooting authorization.

```json
{
  "command": "/absolute/path/to/python3",
  "args": ["-I", "/absolute/path/to/team_tools.py", "mcp"]
}
```

| CLI | MCP tool | Input |
|---|---|---|
| `context` | `atlas_context` | No fields. Reads only the context allowed for this task. |
| `claim` | `atlas_claim` | No fields. Takes the task if available. |
| `progress` | `atlas_progress` | `text` with a short update. |
| `propose` | `atlas_propose` | `screen_id`, `expected_sha256` and `html`. |
| `complete` | `atlas_complete` | `text` describing the result. |
| `cancel` | `atlas_cancel` | `text` explaining why work stopped. |

The CLI reads text and HTML as UTF-8 from standard input. MCP passes them as JSON strings. Text is limited to 4,000 characters, screen identifiers to 160 printable characters and HTML to 8 MiB in UTF-8. A revision is a SHA-256 digest in 64 lowercase hexadecimal digits. All required strings must contain some non-whitespace text. Extra fields, including `board_id`, are rejected.

The server accepts one UTF-8 JSON-RPC message per line. [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio) clients can call `server/discover` or use the tools directly. Include `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta` on every request. [MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) clients send `initialize` and `notifications/initialized` first. The tool list describes the interface. The app checks permission for each individual operation.

## Local connection and failures

For each call the client reads `~/Library/Application Support/AtlasCanvas/address.json`. Set `ATLAS_STATE_DIR` to an absolute directory to use a separate profile. An invalid override fails closed. The client accepts only `http://127.0.0.1:<port>`, ignores proxy settings, rejects redirects and sends `POST /api/tools`. It has no database access and never starts Atlas. Keep the profile and address file under your own account, with no group or public write permission.

The CLI writes one JSON object on success. A failure goes to standard error and returns a nonzero exit code. MCP reports tool failures with `isError: true`. If the app is closed, reopen it and inspect the task before retrying. A timeout can occur after Atlas has committed a change. The client never retries a write automatically. If the revision changed, read the current authorized context and prepare a fresh proposal. For a revoked or expired grant, request a new token from the owner.
