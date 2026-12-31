# Your first decision in Atlas

[Install Atlas for macOS](macos.md) and open the app. **Create board** downloads Canvas and the shared document runtime. You can add Library later to browse your saved boards. **Open HTML** opens a single file with Artifacts. **Choose a set** previews the tools and download size for Team, Design or Personal. Use **All plugins** to build your own set or **Load from disk** for a local package.

Choose **Run setup again** in the sidebar to revisit your preferences, or **Tutorial** to jump into practice.

![Start on this Mac, invite a teammate or use an invitation](images/first-run.png)

## Choose where to work

| Starting point | What to do next | Who has access |
|---|---|---|
| **On this Mac** | Choose a display name and appearance. Pick **Skip AI for now** for a completely local walkthrough. | Your library stays on this Mac. |
| **Invite a teammate** | Choose a connection below, or select **Connect later**. When you have a personal project, review its contents and choose the guest's role before creating an invitation. | Your teammate receives a separate shared copy of that project after device approval. |
| **I have an invitation** | Paste the link or open it directly in Atlas. Check the destination and role, then compare four words with the owner on a separate call. | Only the invited project becomes available. The owner must grant access to this Mac. |

**Over the internet · Trial** is the simplest way to try two Macs on different networks. Both participants explicitly allow public iroh services and need to be online together. The public infrastructure can observe network metadata. For work across time zones, choose **Your own server**, install the [Linux relay](linux.md) and use the one-time owner code from `make pair`. **On a private network** requires a reachable private address, such as a shared LAN or VPN.

If the four words differ, stop and request a new invitation. **Verify later** leaves a request pending. It does not grant access. Check **Inbox** to resume. See [the invitation guide](collaboration.md) for role and delivery details.

## Set up by hand or with help

**Set up manually** walks through the choices for your selected mode. Assistants are optional. To add one, choose a supported subscription program, API connection or local model. Each participant configures [model access and limits](providers.md) independently.

**Set up with AI** takes a short description of how you work. For example, “Our Macs are in different countries and rarely online at the same time.” Keep invitations, project content and credentials out of the description.

- With a connection on this Mac, check the selected assistant, destination, model and text. Sending the request authorizes one call. The preview expires after two minutes or a change to the request or connection. The provider may charge for the call.
- With an external assistant, copy the suggested prompt into your preferred chat and paste the JSON response back into Atlas. Only the proposed mode, connection type, assistant type and theme are accepted. Unknown keys are rejected.
- Review the suggestion before accepting it. Network access, pairing, credentials and code permissions each have their own controls. If the answer fails validation, return to manual setup.

The setup assistant receives the description and instructions for suggesting settings. Atlas excludes library files, discussions and invitations. The description and raw model reply are excluded from saved setup progress.

## Practice on a report export

In the **Pulse** tutorial, both buttons download a report. Decide whether **Continue** or **Download PDF** better predicts what happens.

1. **Compare** the two screen versions. Look for the changed button label.
2. **Pin** the button in B. Click **Download PDF** in the highlighted preview and write a comment. No file downloads.
3. **Discuss** the change. Check that the comment you just wrote appears with the two versions.
4. **Review the task.** Read two prepared opinions, then see the recommendation after both simulated reviewers approve it.
5. **Decide.** Pick A or B. For team practice, either match the example teammate's vote or leave the disagreement open.

![A focused lesson highlights Download PDF in the second design](images/lesson.png)

The lesson uses local practice data. It runs without a model call, a real collaborator or a server. Real connection checks and explicitly authorized setup requests are separate from practice.

Close the window mid-lesson and reopen Atlas to resume the saved step and comment. If two windows try to change setup simultaneously, reload the saved copy in the window that reports a conflict. After finishing, use **View decision** to revisit your comment or **Open projects** to start working. The dashboard keeps the last tutorial result under **Pulse · Report export**.

## Start a real review

Choose **New project** to create an empty canvas, **Import** for existing HTML, or **Three live tools** to try a working sample. Use **Invite** from a personal project when you are ready to share. A real request shows the selected materials before you send it.

[Canvas and keyboard controls](boards.md) · [Working with another person](collaboration.md) · [Two-model review](providers.md)
