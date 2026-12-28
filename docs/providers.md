# Connecting text models

Each Mac has its own connections. Choose a trusted program or API address, select a model, and review the selected material before sending. Subscription tools normally send requests to their providers. A locally hosted API gateway can forward requests too. Check how your gateway handles prompts before sharing source files.

| Connection | Settings | How Atlas loads the model list |
|---|---|---|
| [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) and compatible APIs | `https://api.openai.com/v1` or a custom base URL, model ID, API key | Lists models with `GET /models` |
| [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create) | `https://api.anthropic.com/v1`, model ID, API key | Requests the [model list](https://platform.claude.com/docs/en/api/models/list) |
| [Ollama](https://docs.ollama.com/api/chat) | `http://127.0.0.1:11434` and an installed local model | Lists [installed models](https://docs.ollama.com/api/tags) |
| [Codex CLI](https://developers.openai.com/codex/cli/reference) | Official native `codex` binary | Checks required flags and reads the local model catalog |
| [Claude Code](https://code.claude.com/docs/en/cli-reference) | Official native `claude` binary | Checks required flags and offers model aliases |

Enter a base URL without the final request path. An OpenAI-compatible service on the same Mac might use `http://127.0.0.1:8080/v1`. Its API key is optional. Only `127.0.0.1`, `localhost`, and `[::1]` allow HTTP. Remote services require HTTPS with a trusted certificate. Atlas rejects redirects. Ollama connections require a loopback address and reject model IDs ending in `:cloud` or `-cloud`.

[First-run setup](first-run.md) can help select a connection type. The tutorial uses prepared replies and does not require credentials.

## Choose a model

Open **My assistants → Add assistant** or use the connection step during first run. Choose a provider and give the assistant a name. The **Model** list refreshes when you change connections.

- For an API, check the address before entering a key. Atlas requests the model catalog from that address. Changing addresses clears the key in the form. A saved key is used only for the same connection. For providers without a listing endpoint, manual entry is available when discovery fails.
- Ollama shows installed local models. Select **Refresh list** after installing a model.
- Codex uses visible entries in its local model catalog. If no catalog is available, choose the program default or sign in and open Codex, then refresh.
- Claude Code offers [program aliases](https://code.claude.com/docs/en/model-config#model-aliases). Your plan and provider determine access. The picker cannot verify that a particular subscription covers an alias.

Refreshing the list sends no prompt or project contents. A listed model may still be unavailable on your plan. Editing an existing connection preserves the saved selection until you explicitly change it.

### Test a response

Choose **Check connection**, review the selected model, then choose **Send test**. Atlas sends the fixed prompt `Reply with OK only.` through the same provider as regular questions. The provider may count the test against your quota or API balance. Atlas sends no project files or conversation history, discards the reply after validating it and leaves your saved settings unchanged. The test waits up to 45 seconds or the configured timeout, whichever is shorter. A timeout does not guarantee that the provider cancelled the request.

If a task fails on this Mac, open it in **Tasks** and select **Configure assistant**. Check the connection and save any changes. Open the original job to retry. Check the original result first to avoid duplicate charges. The other participant is responsible for connections on their own Mac.

## Permissions on each Mac

1. Open **My assistants**, add a connection and select the model. A successful discovery request only verifies that operation.
2. In **Permissions on this Mac**, select the project and assistant. Decide whether only you or another editor can initiate a request. Set permission separately for replies, creating variants, external transfers, reading source files and writing a proposal. Blocking a required action prevents the task.
3. In **Context and limits**, decide if nearby screens or a text attachment may be added. Set the daily call limit, optional character limit and expiry. Limits count calls and submitted characters on the executing Mac. They are not currency budgets. Model connections are private until the owner allows requests from the team. Then a teammate sees the display name, model ID and allowed actions.
4. To work with source code, open **Repository and tools** and choose the local folder and allowed relative paths. Each participant configures this independently. An invitation alone grants no repository access.

## Review several projects

Open **Tasks → Choose projects to review**. Select the projects and assistants, enter one question and choose a format. Atlas prepares separate contexts. Check the estimated calls and inspect each prompt before authorizing it. If one project changes before submission, review and retry that project separately. The tasks that already started keep running.

## Ask a question

Select one or more screens or inspect an element. The attachment above the composer shows the screens included with your draft. **Detach screen** drops the HTML from that draft even if the canvas selection remains active. You can still include messages and prior decisions. Open **Full context** to inspect the actual request. Use **Ask assistant**, the `@` picker, or an `@name` mention anywhere in a message. If two assistants share a name, choose the specific connection from the list. Choose what to do and how to review it. A pin on one variant initially includes that screen. Select **Include both versions** to compare the displayed pair. Changing the materials clears the previous confirmation. Inspect **Full context** before sending.

| Format | Calls for an uninterrupted question | Outcome |
|---|---:|---|
| One assistant | 1 | One reply |
| Two opinions | 2 | Two separate answers, both based on the same captured context |
| Edit and feedback | 2 | One writer edits the screen or prepares a separate variant. A second assistant reviews the original |
| Two variants | 2 | Two independent proposals alongside the original |
| Joint answer | Up to 5 | Two independent answers, a draft by the first assistant, then one vote from each assistant on that exact draft |

For a joint answer the first connection can make three calls and the second can make two. A one-request approval covers those steps for the same model and request, subject to local permissions and limits. Atlas labels the draft as agreed only when both confirm the same text. Use **Show both opinions** to inspect the inputs to the decision. A disagreement, cancellation or missing reply leaves the result unconfirmed. Two connections can point at the same underlying model. Choose different models if you want distinct perspectives.

**Review request** shows the captured context before **Send request**. It contains up to 25 recent messages in the relevant thread, 20 project decisions or votes, selected HTML sources and associated comments. Excerpts can be truncated. The selected element is identified by its selector and screen revision. The overall context must be below 2 MiB. Add adjacent screens or one UTF-8 `.txt`, `.md`, `.csv` or `.json` file up to 64 KiB when each assistant permits it. The question and materials belong to the shared project. Check for secrets first.

Changing a connection, permissions or selected materials can invalidate an open confirmation. Open the request again and inspect it. Changes to a visual revision can invalidate an assistant's proposal even if only a linked stylesheet changed.

## Live previews

For screen proposals Atlas requests streaming text from OpenAI-compatible chat endpoints, Anthropic Messages and Ollama. The same request can return ordinary JSON. An incompatible endpoint can reject streaming. Atlas reports that failure without silently resubmitting a billable request. CLI connections expose task stages and a final result.

Only the executing Mac can read a partial draft. The preview retains at most 131,072 characters of visible HTML in memory and shows a single sandboxed frame with scripts and external resources disabled. An incomplete layout can differ from the final screen. Pausing the preview stops refreshing the frame. Cancelling the task, losing permission or changing the source invalidates the preview. Neither partial HTML nor hidden reasoning enters the shared event stream. The original submitted context and the final approved task output follow the project's regular sharing rules.

The default for a new pin is a separate variant. In a shared project, update both Macs before choosing **Edit in place**. A request on your Mac that originates from your teammate always asks for approval before replacing a screen. A checkpoint is saved even with automatic backups off.

## Automatic replies and task history

Open a specific message with **Discuss**, then choose **Automatic replies**. Select assistants, a delay of 5–300 seconds and 1–10 follow-ups. Consecutive human messages restart the delay. Assistant answers, task notes and progress events do not schedule new replies. Disable the option in the same thread to cancel pending automatic participation. Active provider requests have separate cancellation controls.

The **Tasks** tab shows both live and past work. Open a row for the initiating participant, selection, progress, submitted context and available result. A task note preserves the existing chat draft. It informs your teammate without changing a prompt already sent. Closing a running app may interrupt a request. Check the result before explicitly retrying.

## Subscription tools

1. Install the provider’s official native executable. Sign in personally and check that your plan permits scripted use. Atlas leaves API key environment variables out of the CLI process.
2. Enter the absolute path to the executable or leave it blank. Atlas looks in `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.local/bin`. For Codex and Claude Code it also checks the corresponding app’s Resources directory. The executable must belong to your account or root and must exclude group and world write access.
3. Select a model. To build the list, Atlas runs the help command in isolation. To verify access, run the [response test](#test-a-response). If the CLI rejects a required option, update the native tool or configure a separate API connection.

Each run starts in a temporary directory. Atlas sends the prompt through standard input. The system sandbox limits file access and which executables may run. If macOS cannot enforce isolation, Atlas stops the request. Apple has deprecated `sandbox-exec`, so check compatibility after system updates.

Codex runs with `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, and a read-only sandbox. Atlas disables the shell, search, image viewing, memory, hooks, and subagents. The official program can read its own login file through a temporary read-only link. On macOS, Codex can read two system counters for managed preferences.

Claude Code runs in safe mode with no tools or MCP servers, slash commands disabled, and session persistence off. Atlas passes the [one-turn limit](https://code.claude.com/docs/en/cli-reference) even if help omits it. Claude Code uses the original home path for native sign-in and a private [temporary directory](https://code.claude.com/docs/en/env-vars) for each run. Atlas grants no general home-folder access and does not import Claude tokens. After verifying the official executable’s signature, Atlas gives Claude Code and its local Keychain helper read access to the encrypted file `~/Library/Keychains/login.keychain-db`. This applies to the offline sign-in check and to model requests. Other keychains remain outside this permission. Some login methods, managed profiles, and tool versions may be incompatible with these limits. Atlas does not switch providers automatically.

### Claude Code sign-in on macOS

Use the [official native Claude Code](https://code.claude.com/docs/en/setup). In **My assistants**, choose **Claude Code** and **Check Claude Code sign-in**. Atlas checks the executable’s Anthropic signature before allowing the native client to use the system Keychain tool. It runs `claude --safe-mode auth status --json` with networking disabled. Only the sign-in status reaches the interface. This local check does not send a model request or verify the availability of a particular model.

If Claude Code reports no login, sign in through its own `claude auth login` command in Terminal. Run `claude auth status` with the same executable configured in Atlas. Check sign-in again and use **Check connection** for a real response. Follow [Anthropic’s authentication rules](https://code.claude.com/docs/en/legal-and-compliance). Never paste a subscription token into Atlas.

## Responses and source files

These connections accept text. Atlas returns the final text and the input and output token counts when available. It excludes hidden reasoning and CLI diagnostics. Timeouts range from 1 to 300 seconds. A provider may still process and bill a submitted request after cancellation or disconnection. There is no automatic retry.

Select up to 12 UTF-8 source files by relative path. The limit is 96 KiB per file and 256 KiB combined. Atlas rejects hidden files, links, binary data, known secret filenames, and some common credential patterns. These checks cannot identify all sensitive data. Review the content before sending it.

Atlas reads the selected files again before writing a comparison. If their revision has changed, request a new proposal. A separate local folder contains the originals in `original/`, the proposed versions in `changed/`, and a `changes.diff` file. The model cannot add an unapproved path, write into the working folder, or overwrite an existing comparison. Review the proposal yourself. Preparing a comparison does not run code, tests, Git commands, or publishing tools.

## Verification

With Python 3.11 or later and `certifi` installed, run `python3 -IB checks/test_providers.py -v`. The tests use synthetic files, temporary executables, and a loopback HTTP server. They do not consume a subscription or verify live account access.
