# Work on the same project from two Macs

A shared project has one owner and one guest. Each person installs [Atlas](macos.md) and keeps a local copy. Only a project you invite someone into is shared. The original personal project stays separate.

## Choose a connection

| Mode | First step | When a Mac goes offline |
|---|---|---|
| Local | Create a project and skip invitations | Work stays on this Mac |
| Direct Mac connection | Start a listener on a private address reachable by the other Mac | Changes wait in the sender's queue until the two apps can reach each other |
| Over the internet · Trial mode | Both people agree to use the public iroh network | Changes wait until the two apps are online together |
| Relay service | An administrator sets up a [Linux server](linux.md) and the project owner pairs once | Once the relay acknowledges a change, the other Mac can receive it later, even after the sender quits |

An assistant runs through the Mac where its owner set it up. A relay can deliver a task to that Mac later. It cannot run the model while the app is closed.

### Try it from different networks

1. Each person can choose a display name in **My profile**. This name also appears beside their cursor.
2. On the owner's Mac, open a canvas and select **Invite**. Choose **Over the internet · Trial mode**. Read the connection notice. Select **Allow iroh connections** if you agree.
3. Review the project contents and select an editor or viewer. Create and privately send the invitation.
4. The guest opens the link in Atlas or pastes it into **Invitation** on Home. Compare the owner ID with the sender. Review the same network notice and explicitly agree before connecting.
5. [Confirm the four words](#confirm-the-four-words) before opening the shared copy.

No public IP, router configuration or SSH is required on the two Macs. The optional helper uses [iroh](https://docs.iroh.computer/) to find the other endpoint and establish an encrypted QUIC connection. The network may carry traffic through a relay if a direct path is unavailable. Public nodes can observe network metadata such as endpoint IDs, connection times, addresses and transfer size. See [iroh security and privacy](https://docs.iroh.computer/deployment/security-privacy).

The provider describes its [public relays](https://docs.iroh.computer/add-a-relay) as development and testing infrastructure. This mode has no Atlas uptime guarantee. Both apps must be reachable at the same time. Use your own relay for unattended delivery or when a third-party rendezvous service is unsuitable.

After consent, Atlas can resume that route for active projects on subsequent launches. **Settings → Over the internet** lets you pause trial connections on this Mac. This leaves private-network and self-hosted connections alone. Check the queue before quitting or switching devices.

Starting in 0.4.4, slow transfers display the volume sent or received for the current request. A full request can run for longer than 30 seconds if bytes keep flowing. The relay limits each journal page to about 512 KiB with room for one older, larger event. After a disconnect, Atlas retries the unfinished page from the last saved sequence. Update the owner's Mac in internet and private-network modes, or upgrade the Linux relay if you host it separately. The service indicator shows connectivity to that relay. A teammate can still be offline.

Moving a shared copy to Trash pauses its local exchange. Restore it to resume. Other boards keep their own connections.

If **Receiving shared copy** pauses, keep Atlas open on both Macs. **Project connection** shows how many packets have been saved once the first one arrives. After repeated network failures without progress, the guest opens a fresh connection and resumes from the last saved packet. Choose **Reconnect** to try sooner. You can close the window during transfer. An approved guest can resume without another invitation.

### Choose a relay and resume a transfer

In 0.4.5, enable the trial internet mode and open **Settings → Over the internet**. **Automatic** compares the four built-in iroh relays. Atlas checks HTTPS availability and sends ten ICMP echoes per relay. A partial response triggers a second sample. The score is the median round trip in milliseconds plus 10 ms for each percentage point of missed echoes. If ICMP gives no replies, the HTTPS response time is used instead. An improvement must reach both 10 ms and 15% to replace a working automatic choice. Atlas checks again after five minutes. Choose **Check now** to refresh.

Select a region to override that choice on this Mac until you select **Automatic** again. The requested relay and the one confirmed by the helper may differ during a switch. Another member can have a different home relay, and a direct connection can bypass both. The loss measurement describes probe packets from this Mac, not the contents of the transfer.

In 0.4.7 a guest whose project status check times out requests a fresh connection on the next retry, subject to the reconnect cooldown. In **Automatic** mode the new connection can use the full iroh relay list even when the previous region still passes its local probe. If you selected a region manually, Atlas keeps that choice. Switch back to **Automatic** to allow other routes. A timeout during the status check appears as `sync.status` in Diagnostics. It does not identify a missing change.

Update both Macs and any self-hosted relay to resume within a large journal entry. The connection window shows the entry number and saved data. When transfer resumes, the client validates the remaining bytes with the saved encrypted prefix before committing an entry. Up to eight partial entries are kept for 24 hours. An older relay starts that entry over. Repeated validation or installation errors pause after three attempts. Open **Diagnostics** and retry after correcting the cause.

A certificate mismatch or revoked access cannot be resolved by reconnecting. Verify the destination with the owner before continuing. Update both Macs if you take turns hosting projects.

### Use a private network

On the owner's Mac, go to **Settings → Direct Mac connection**. Select a reachable private address. Port `0` chooses a free port. Start the connection and invite the other person. The app includes the destination and certificate fingerprint in the invitation. Atlas uses the selected route without silently switching to iroh.

Keep the owner's app running. Restart the listener from settings if it has stopped. Reuse its saved address and port for existing invitations and projects. If the private address is no longer reachable, restore that network or choose another connection for a new shared copy. Do not expose the desktop library port to the internet.

### Use your own Linux relay

Follow [the installation instructions](linux.md) for a dedicated server or an existing reverse proxy. The administrator runs `make pair` on the server. In **Settings → Relay service**, enter the returned URL and single-use code on the owner's Mac. The pairing code is for the owner. Each collaborator uses a project invitation instead.

Both apps make outbound connections to the relay. The Mac addresses can change. If a connection fails, check **Relay service**, the project status in the toolbar and `make status` on the server. A successful connection check measures a request to the service, not end-to-end rendering time.

## Confirm the four words

An invitation is for one project, one guest and one role. It lasts 15 minutes. A replacement closes the previous invitation. Keep the link private. Opening the preview displays the destination and role before joining. The guest receives project contents only after the owner accepts the specific device.

After the guest joins, both Macs display the words in the connection window. If the owner closed it, open **Inbox → Confirm the new Mac**.

Read the four verification words to each other on a separate trusted channel, such as a call. Compare them in order. The words are intentionally identical across interface languages. If they differ, reject the request and start again. If they match, the owner chooses **Grant access**. Open the **shared** project on each Mac.

| Permission | Owner | Editor | Viewer |
|---|:---:|:---:|:---:|
| Inspect and run shared screens | ✓ | ✓ | ✓ |
| Discuss and propose changes | ✓ | ✓ | |
| Vote on a revision | According to the rule | According to the rule | |
| Change project decision rules and manage the guest | ✓ | | |
| Grant access to another person's files or accounts | | | |

In **Invitations and devices**, the owner can reject a pending device or revoke an active member. Revocation stops new delivery to that member. Previously received copies and exports stay on their devices. Start a fresh shared copy when you need a new membership.

## Discuss a screen

On **Canvas**, press `C` or choose **Add comment**. Click a control, type your comment and press Enter. Click the numbered marker to read replies or write another. Escape dismisses the card. **Resolve discussion** marks it complete and cancels pending automatic replies. A new message or **Reopen discussion** reopens the thread. A gray marker near the top of a screen points to an earlier revision. Select the current version explicitly before requesting another edit.

Use **Comments** to find open threads and toggle resolved ones. Choose **Settings → Appearance and controls → Canvas comments** to switch between the Atlas and warm styles and move the comment button to the top, right edge or bottom. These settings are local to your Mac.

For a formal review of an element, use **Comments → Review with MCP**. Select **Discuss on canvas** on an existing element comment to start a conversation from it. The original review remains in **Comments**. Resolving a conversation leaves the separate review decision intact.

Use the **People** and **Assistants** filters to narrow the feed. A failed assistant has its own error card. A retry opens a new request for review and preserves the other reply. Check the context and any attachments before sending again.

Use **Chat** for a side panel, or switch to **Discussions** for a full conversation with A/B previews. Enter sends a message. Shift-Enter adds a line. **Discuss** opens a thread. Drafts remain separate per project and thread in the current window. Choose **Attach A** or **Attach B** even before typing. You can inspect another version without changing this choice. Detaching a screen leaves its HTML out of the next request. The preview shows what the selected assistants will receive. For a tracked change with a return reason and a code handoff, use [element comments](boards.md) on the canvas.

![A pinned comment about missing measurements beside two chart previews](images/discussion.png)

Regular messages do not start a model call by default. Choose **Ask assistant** or type `@` anywhere in a message. The picker identifies your teammate, assistants and the Mac each one uses. Use the arrow keys and Enter to select a name. Escape closes the list. Mention two assistants to prepare a pair of requests. Check the recipients, materials and permissions before sending. See [model setup and costs](providers.md).

### Follow a change

- **Side-by-side variant** is the default for a pin. Use **Edit and feedback** to have one model create a variant and a second model assess the same original. **Two variants** asks both models to create their own proposals.
- **Reply only** keeps the canvas unchanged. Read individual replies or ask for a joint answer. Model agreement and human approval are separate decisions.
- **Edit in place** changes just the selected screen. It requires a reviewed request, one writer and an eligible stored screen. A linked workspace can create a separate variant. A shared board requires both Macs to confirm support and an editor on the other end. The remote executor must approve an in-place request explicitly. If a teammate is running an older version, use a separate variant or a reply.

Markers show the selected element when its coordinates and revision match. Otherwise the assistant works at screen level or appears only in Tasks. Select an active assistant to follow the target. A supported [streaming connection](providers.md#live-previews) can display one local draft. Pausing the preview leaves the request running. To stop the request, use **Cancel task**. A result already committed by the other Mac can arrive while a cancellation is in transit.

Follow **Before and after** from a pin, the proposal in Discussions or the task to compare an in-place edit. **Restore original** first saves another checkpoint, then restores that screen only if it still matches the proposal. An edit on another screen stays intact. If the same screen changed again, review the versions in History. Personal automatic backups are independent of this checkpoint.

**Tasks** groups work by question. The stages of a joint answer stay in the same row. In **Edit and feedback**, one row shows both assistants, the review and the team's vote. Open either assistant to inspect its own task. A vote on the new variant also appears in Tasks. For an in-place edit, the decision refers to the published revision. Restoring the original does not transfer approval to it. Starting a new review from two finished answers creates a second request. Choose **Discuss** to jump to the question, even in a long conversation. Compare the assistants' answers and the separate **Team decision** column. **Finished** describes execution. **Undecided** and **Decided** use human votes on the reviewed screen revisions. A task without a screen has no screen vote. **Needs approval** shows requests waiting for you on this Mac.

Open an assistant's name to inspect its work, permissions and step history. Add a note to clarify something without cancelling the current request. A note is visible to the team and leaves the in-flight prompt intact. Start another reviewed request if an assistant needs the new information.

![The assistants agree while the human decision is still open](images/dashboard.png)

### Choose a version and hand it off

1. Use **Create variant**, or ask an assistant to create a separate variant from one selected screen. Compare the source and proposal. You can also finish a conversation by recording a decision without changing the canvas.
2. The owner chooses two rules in **Decision rules**. One controls the primary variant, the other controls development. Each can allow any editor, both participants or the project owner. Use the two-person rule with an editor guest.
3. Use **Your vote** in Discussions, Canvas or Tasks. Change your choice or select **Withdraw vote** to remove your own vote. Choosing a different variant in the same family replaces your earlier choice. Returning a variant with a reason clears approval. An edit to the source, dimensions or referenced resources requires approval of the new revision. Changing the rules resets previous votes.
4. Choose the development action separately. Each executor's Mac checks the approved revision, its own permissions and the selected files. Atlas can prepare a local patch for review. No commit, push or deployment follows automatically.

With the two-person rule, different choices remain open until both participants pick the same version. With the one-vote rule, a new choice can replace the selected variant. If both people pick different variants offline at the same decision number, the owner's choice wins the tie. A subsequent choice can change it. Withdrawing from an approved decision clears development permission, even when the remaining vote still satisfies the screen rule.

**Updating an existing pair.** Install 0.2.0 or later on both Macs before handing off development. Each development vote refers to the current screen approval. A delayed vote from before a withdrawal, or a legacy vote with no approval identifiers, cannot approve a newly agreed screen. Reopen the current screen and approve development again on the updated clients.

## Understand sync status

```mermaid
flowchart LR
  A["Mac A · local project and outbox"] <-->|"Signed, encrypted changes"| R["Delivery journal"]
  R <-->|"Live updates and catch-up"| B["Mac B · local project and outbox"]
  A --> M["Assistant configured on A"]
  B --> N["Assistant configured on B"]
```

The journal runs on the Linux host or on the owner's Mac in the two peer modes. A committed local change can appear immediately in your copy. A nonempty outbox means the delivery service has not acknowledged every change. An empty outbox does not prove that your teammate has read the update.

Each client resumes from its saved journal position. Retries reuse operation IDs. Cursors expire and are excluded from history. Your camera, selected screen and prototype input remain local. Changes to different screens can merge. Parallel changes to the same HTML can produce two variants. Review conflicting text or layout choices in chat. Atlas preserves an earlier version for recovery. A stale choice must be reopened against the latest state.

### What leaves the Mac

- A new shared copy includes the selected board's screens, project resources and shared layout. Review the full project folder first. Other bundled assets can be included even if a visible screen does not reference them. Choose whether to include existing notes, comments and version history.
- The [desktop transport](../macOS/transport.py) uses PyNaCl for [encryption](https://pynacl.readthedocs.io/en/latest/public/) and [signatures](https://pynacl.readthedocs.io/en/latest/signing/) on event content. The [relay](../server/PROTOCOL.md) sees device and project identifiers, authorization metadata, packet size, order and timing. It can delay or interrupt delivery. It has no project decryption key or AI credentials.
- Each Mac stores project data locally in SQLite. Protect the device and backups. Keychain protects the wrapping key for stored secrets. This does not encrypt the entire local library. A relay backup alone cannot replace a lost device key or recreate a complete working environment.
- Assistant questions, selected project material, attachments, outputs and progress become part of the shared workflow. A cloud provider sees the submitted prompt. Repository access is separate. Source file selection and generated patches remain on the executing Mac. Review any material before sharing it.

The integration checks use isolated clients on a single machine. See [the benchmark method](development.md#measure-delivery) for interpreting latency. Test a real route with a non-sensitive sample before relying on it.
