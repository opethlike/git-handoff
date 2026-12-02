# Handoff

**Pick up unfinished Git work on another computer.** Send a branch, its unpushed commits, staged and unstaged edits, and the new files you select. The receiver reviews the file list and restores a fresh working folder. A note and test command can go with it.

Handoff runs in a local browser tab on macOS or Linux. Send directly over SSH or share a portable Handoff file.

![Handoff showing the branch, changed files, note, and test command before restoring a working copy](docs/restore.png)

## Quick start

Requires Node.js 22 or later and Git 2.39 or later. Direct delivery uses OpenSSH.

~~~sh
git clone https://github.com/opethlike/git-handoff.git
cd git-handoff
npm start -- ui /path/to/your/project
~~~

1. On **Send**, inspect a Git project with at least one commit.
2. Select the new files you want to include.
3. Click **Review handoff** to see the files and revision.
4. Click **Download file** and share the `.handoff` file with the recipient.
5. On the receiving computer, open **Inbox** and click **Import file**.
6. Choose a new folder and click **Restore working copy**.

## Send directly over SSH

Set up key-based SSH access to the receiving computer and verify its host key. An SSH alias or a user@hostname works. Configure custom ports, keys, or jump hosts in your OpenSSH configuration and use the alias in Handoff. On macOS, the receiving computer needs [Remote Login](https://support.apple.com/guide/mac-help/allow-a-remote-computer-to-access-your-mac-mchlp1066/mac).

In **Review handoff**, expand **Add an SSH device** and save the device name and SSH alias. Select it to send. A transfer appears in **Inbox** on the target computer once the upload finishes. The receiver can open Handoff after delivery.

## Use the command line

Install the CLI with `npm install -g .` from the Handoff checkout. Run the commands below from the Git project root.

~~~sh
handoff test -- npm test
handoff pack /tmp/editor-fix.handoff --include 'notes/next step.md' --note 'Verify draft reload.'
handoff inspect /tmp/editor-fix.handoff
handoff send /tmp/editor-fix.handoff mac-mini
~~~

On the receiving computer, use **Inbox** or give the CLI the file and a new path.

~~~sh
handoff restore /tmp/editor-fix.handoff ./continued-work
~~~

**Copy test command** is available after restore. The command is displayed as text for the recipient to run when ready. Use **Open folder** to find the restored checkout.

## What travels

- Handoff includes every Git commit reachable from the selected HEAD. Use a checkout with complete history and review the history and files before sharing a bundle.
- Both Git change layers travel independently. A file with staged and unstaged edits keeps both layers.
- The file list includes tracked edits and the untracked regular files you select. Git ignore rules apply. For projects that use submodules, initialize them separately from a trusted remote.
- The recipient gets a local branch at the reviewed commit or a detached HEAD if the sender used one. Set a trusted remote before pushing from the new checkout.
- Direct sends land in the receiving SSH account’s `~/.handoff/inbox`. Exported files carry a checksum to detect damage. Use files from people you trust. The current file size limit is 128 MiB.

## Development

~~~sh
npm test
~~~

The tests cover partial staging, binary edits, file modes, unpushed history, selected files, concurrent restores, and the local review and restore API. Handoff uses the Node.js standard library, Git, and the system OpenSSH client.

MIT licensed. See [LICENSE](LICENSE).
