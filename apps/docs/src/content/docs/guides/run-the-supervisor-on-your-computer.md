---
title: Run the supervisor on your computer
description: Connect your computer to an instance, and run your supervisor turns with your own Claude Code or Codex sign-in.
---

Run your supervisor turns on your own computer, with the Claude Code or Codex that you use there. The instance keeps the conversation and runs the tools. Your computer runs the harness, and your sign-in never leaves it.

The desktop app sets this up for you: see [Run conversations on this computer](/guides/use-the-desktop-app/#run-conversations-on-this-computer). You can then use the computer from the desktop app and from the [web UI](/guides/open-the-web-ui/#choose-where-a-conversation-runs) while the desktop app is open. To connect a computer without the app, such as a server, follow the steps on this page.

## Prerequisites

- Project operator access or higher in the conversation's scope. Unlike a supervisor on the instance's host, a turn on your computer doesn't need instance admin access.
- Claude Code 2.1.311 or later, or Codex 0.164.0 or later, installed and signed in on your computer. Pi and OpenCode run only on the instance.
- For Codex, a sign-in that Codex keeps in a file, which is its default. usine can't use one in the system keychain. If you set `cli_auth_credentials_store` to `keyring` or `auto`, set it to `file` in the `config.toml` of Codex and run `codex login` again.
- HTTPS access to the instance. Without the desktop app, also the `usine` command from `@usine/server` on your computer.
- A [device token](/guides/create-a-device-token/) of your own, with all of your access. The desktop app uses the token that it got when you signed in. Without the app, create one with `usine sign-in`. The instance refuses a token with narrower scopes or with a list of **Operations**, because your turns run with your full access.
- If the instance's plugins have operations that you can call, the token must list all of them. Neither the app's sign-in nor `usine sign-in` adds any. Open **Tokens** in the app or the web UI, select **Edit scopes** on the token, and pick every operation under **Plugin operations**. Then select **Check again** under **Settings… > Supervisor** in the app, or start the command again.

## Connect your computer from a terminal

1. Sign in on your computer, and save the token that the command prints in your password manager:

   ```sh
   usine sign-in https://usine.example.com
   ```

2. Start the connection. Put the token in `USINE_TOKEN` first; the command reads it from standard input:

   ```sh
   printf '%s\n' "$USINE_TOKEN" | usine computer https://usine.example.com --name "Ada's laptop"
   ```

3. Wait for `Connected to the instance`. The line lists the harnesses that can run turns.

The instance checks the token again every 15 seconds and before each turn. If you get more access than the token has, or a new plugin adds an operation that you can call, the instance closes the connection, the command ends, and your turns wait. Edit the token's scopes on **Tokens**, or sign in again, and restart the command. If the instance can't complete the check, it also closes the connection; the command connects again when the instance answers.

Leave the command running. It connects again after a network failure or sleep. It ends when the instance refuses the token, when you removed the computer, when you already have 20 computers on the instance, or when the two sides need the same usine version. See [`usine computer`](/reference/cli/#usine-computer) for the options.

To check what the instance knows about your computers, list them:

```sh
curl --fail-with-body https://usine.example.com/api/computers \
  -H "Authorization: Bearer $USINE_TOKEN"
```

For each computer and harness, `available` says whether it can run a turn now, and `line` is what the apps show about it, such as `Claude Code · Claude Max` or `Not signed in`. The answer also says whether the harness is installed and signed in, its version, the kind of sign-in (such as `Claude Max`, `ChatGPT Plus`, or `API key`), and its models. If usine can't use a sign-in, `problem` says what to do. These checks make no model call. They don't report your account's email address.

The computer checks its harnesses when it connects, when you select **Check again** in the desktop app, and when a script calls `POST /api/computers/<id>/check`. Each check reads the `PATH` of your login shell again, so it finds a harness that you installed or moved since the last one, and the next turns use that `PATH`. While the computer can't reach the instance, it checks the harnesses at most once every 10 minutes, and again as soon as it's back.

## Run a conversation there

In the desktop app or the web UI, choose the computer in **Runs on**, below the message box.

In a script, set `place` on a message, with the ID of your computer and the harness, model, and effort to run:

```sh
curl --fail-with-body https://usine.example.com/api/conversations \
  -H "Authorization: Bearer $USINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "scope": { "_tag": "Project", "project": "alpha" },
    "message": {
      "body": "Which runs need attention?",
      "place": {
        "_tag": "Computer",
        "computer": "<computer ID>",
        "brain": { "harness": "claude", "model": "<model ID>", "effort": "high" }
      }
    }
  }'
```

Use a browser session, or a token that has all of your access, like the one that connects the computer. usine refuses a message for your computer from any other token, because the answer can have files that the token can't read. usine checks the token again before the turn starts, and fails the turn if the token has lost some of your access.

The conversation keeps that place for later messages. To change it, send `place` again, or `{ "_tag": "Instance" }` to return to the instance's supervisor. The change applies from that message's turn on. A turn that runs in another place than the one before it starts a new harness session, and usine [sends the earlier messages](/guides/ask-the-supervisor/#continue-after-a-new-session) with it.

Only your turns run on your computer. When another member posts in the same conversation, their turn runs on the instance. So do the turns that [supervisor rules](/guides/ask-the-supervisor/#start-turns-from-events) start. A turn that reports the answers to permission requests runs where the turn that made them ran.

Before it sends a turn, the instance checks your computer's last report of the harness. If the harness is missing, outdated, or signed out there, your computer checks it again, and the turn fails with the reason if it still can't run.

Each turn records where it ran in `ranOn`: the place, the computer's name, the member, and the kind of sign-in. The sign-in is there once your computer has started the turn. A turn that arrives while your computer checks its harnesses after a lost connection starts when that check ends.

## If your computer isn't connected

A turn for a computer that isn't connected waits, and the conversation's later messages queue behind it. It starts when the computer connects. A member who can post in the conversation can cancel it with **Cancel**. The member who posted the message can select **Run on the instance**. A script moves the turn with this request:

```sh
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $USINE_TOKEN" \
  https://usine.example.com/api/conversations/<conversation ID>/turns/<turn ID>/move
```

The move needs a supervisor on the instance, and a member who can post there. The turn still runs with the access of the member who posted it, so that member must be able to post there too: on an instance whose supervisor runs on its host, both must be instance admins. Otherwise, the request fails with the reason, and the turn keeps waiting. usine never moves a turn by itself.

A turn also waits when your computer already runs 16 turns, and says **Waiting for `<computer>` to finish another conversation.** It starts when one of them ends.

If the computer disconnects during a turn, the harness stops and the turn fails with `<computer> disconnected before the answer was complete.` Select **Try again** to send the message again. If your plan reaches its usage limit, the turn fails with the time that the limit resets. A turn fails too when your computer needs more than 10 minutes to get ready for it, downloads included.

## What the harness can do on your computer

usine starts the harness in a folder that it makes for the conversation, and limits it. The two harnesses have different limits:

| | Claude Code | Codex |
| --- | --- | --- |
| Read | Its read and search tools, in the conversation's folder. usine refuses every path outside it, also through a link. A file that a message mentions as `@path` isn't attached. | Any file that you can read. |
| Write, edit, and shell | Refused | Commands run in the read-only sandbox of Codex without asking for approval. The sandbox refuses writes. |
| Network | No network tools | Off for commands |
| Your own configuration | Not loaded: settings, hooks, plugins, MCP servers, and `CLAUDE.md` | Not loaded: rules, hooks, MCP servers, settings, and `AGENTS.md` |

Every member who can read the conversation can read the answers of your turns. Claude Code reads only the turn's folder. Codex can read any file on the computer that you can read, and can quote it in an answer. What it reads and answers also depends on text by others, such as earlier messages of other members and the titles of issues. If the readers mustn't see your files, choose Claude Code.

Codex rules that always allow a command run it outside the sandbox. That's why usine runs Codex with a home folder of its own, `harnesses/codex` in the data folder, which has a link to your `auth.json` and nothing else of yours. The rules in the system folder `/etc/codex/rules` apply in every home, so usine refuses to run Codex on a computer that has them.

The instance doesn't run commands on your computer itself. It sends messages, tool results, attachments, and the source of the repositories that you can read. usine's tools, such as retrying a run, run on the instance with your access, and make the same [permission requests](/guides/ask-the-supervisor/#answer-a-permission-request).

usine also limits how much one turn can use. A turn fails when a repository's source is larger than 1 GiB compressed or 4 GiB unpacked, or when the turn and the instance send each other more than 256 MiB.

usine doesn't read, copy, or send your sign-in. The harness reads it, and refreshes it in place. usine also removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and their base URL variables from the harness's environment, so a key in your shell never replaces your plan.

## Files on your computer

`usine computer` keeps its files in a folder under `~/.usine/computer`, with its own folder for each instance address, including the scheme and port, and each computer ID. The log line `Starting usine computer` has the path in `data`. The folder has one folder per conversation, the home folder of usine's Codex with its sessions, and one copy of each repository's source, which a newer revision replaces. To remove them, stop the command and delete the folder.

Two links that run at the same time, such as those of two accounts or of the desktop app and a terminal, never share a folder. If two accounts have the same computer ID on one instance, the link that starts second uses a folder with `-2` at the end of its name. If you set a folder with `--data` that another running link uses, the command ends and says so.

Without `--id`, the computer's ID is in a file that ends in `.id`, beside the folders. If you delete that file, the next start adds a new computer. With `--data`, the ID is in the file `id` in that folder instead.

Earlier versions had one default folder for each instance address. The first start without `--data` keeps the ID that was in that folder and removes the conversations, the sources, and the home folder of usine's Codex from it. This happens once for each address. Your own files there stay, and so do folders whose name starts with `binaries-`, which you can delete. The whole folder stays if it is a symbolic link, or if you have used it, or a folder in it, with `--data` since the update. If usine can't read the ID there, as when the folder is a symbolic link to a disk that isn't connected, nothing is removed, and the command ends and says so. Connect the disk or correct the file `id`, or set `--id`: the command then starts with that ID, and a later start keeps the earlier one. A conversation that ran in the earlier default folder goes on in a new session, which gets its earlier messages. With the same `--data` folder as before, conversations keep their session. Stop any `usine computer` of an earlier version before you start a newer one.

## Stop using a computer

Stop the command with Ctrl+C. To also remove the computer from the instance, select **Remove** beside it on **Settings > Supervisor** in the web UI, or under **Supervisor** in the desktop app's **Settings…**. A script sends `DELETE /api/computers/<computer ID>` with a token that has all of your access. The instance then refuses that computer's ID, so the computer doesn't return by itself. To add it again, turn on the switch in the desktop app, or start the command with a new ID in `--id`. Revoking the token on **Tokens** closes the connection too.
