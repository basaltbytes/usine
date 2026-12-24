---
title: Run the supervisor on your computer
description: Connect your computer to an instance, and run your supervisor turns with your own Claude Code or Codex sign-in.
---

Run your supervisor turns on your own computer, with the Claude Code or Codex that you use there. The instance keeps the conversation and runs the tools. Your computer runs the harness, and your sign-in never leaves it.

## Prerequisites

- Project operator access or higher in the conversation's scope. Unlike a supervisor on the instance's host, a turn on your computer doesn't need instance admin access.
- Claude Code 2.1.311 or later, or Codex 0.164.0 or later, installed and signed in on your computer. Pi and OpenCode run only on the instance.
- The `usine` command from `@usine/server` on your computer, and HTTPS access to the instance.
- A [device token](/guides/create-a-device-token/) of your own, with all of your access. The instance refuses a token with narrower scopes or with a list of **Operations**, because your turns run with your full access. If the instance's plugins have operations that you can call, the token must list all of them too. A token from `usine sign-in` lists none: open **Tokens**, select **Edit scopes**, and pick them under **Plugin operations**.

## Connect your computer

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

Leave the command running. It connects again after a network failure or sleep. It ends when the instance refuses the token, when you remove the computer, or when the two sides need the same usine version. See [`usine computer`](/reference/cli/#usine-computer) for the options.

To check what the instance knows about your computers, list them:

```sh
curl --fail-with-body https://usine.example.com/api/computers \
  -H "Authorization: Bearer $USINE_TOKEN"
```

For each harness, the answer says whether it's installed and signed in, its version, the kind of sign-in (such as `Claude Max`, `ChatGPT Plus`, or `API key`), and its models. These checks make no model call. They don't report your account's email address.

## Run a conversation there

Set `place` on a message, with the ID of your computer and the harness, model, and effort to run:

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

The conversation keeps that place for later messages. To change it, send `place` again, or `{ "_tag": "Instance" }` to return to the instance's supervisor. The change applies from that message's turn on. A turn that runs in another place than the one before it starts a new harness session, and usine [sends the earlier messages](/guides/ask-the-supervisor/#continue-after-a-new-session) with it.

Only your turns run on your computer. When another member posts in the same conversation, their turn runs on the instance. So do the turns that [supervisor rules](/guides/ask-the-supervisor/#start-turns-from-events) start.

Each turn records where it ran in `ranOn`: the place, the computer's name, the member, and the kind of sign-in.

## If your computer isn't connected

A turn for a computer that isn't connected waits, and the conversation's later messages queue behind it. It starts when the computer connects. A member who can post in the conversation can cancel it with **Cancel turn**, or move it to the instance:

```sh
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $USINE_TOKEN" \
  https://usine.example.com/api/conversations/<conversation ID>/turns/<turn ID>/move
```

The move needs a supervisor on the instance, and a member who can post there. The turn still runs with the access of the member who posted it, so that member must be able to post there too: on an instance whose supervisor runs on its host, both must be instance admins. Otherwise, the request fails with the reason, and the turn keeps waiting. usine never moves a turn by itself.

If the computer disconnects during a turn, the harness stops and the turn fails with `<computer> disconnected before the answer was complete.` Post the message again to run it again. If your plan reaches its usage limit, the turn fails with the harness's message and the time that the limit resets.

## What the harness can do on your computer

usine starts the harness in a folder that it makes for the conversation, and limits it. The two harnesses have different limits:

| | Claude Code | Codex |
| --- | --- | --- |
| Read | Its read and search tools, in the conversation's folder. usine refuses every path outside it. | Its read-only sandbox, started in the conversation's folder. The sandbox stops writes, but not reads elsewhere on the computer. |
| Write, edit, and shell | Refused | Writes are refused. Commands run in the read-only sandbox without asking for approval. |
| Network | No network tools | Off for commands |

The instance can't run commands on your computer. It sends messages, tool results, attachments, and the source of the repositories that you can read. usine's tools, such as retrying a run, run on the instance with your access, and make the same [permission requests](/guides/ask-the-supervisor/#answer-a-permission-request).

usine also limits how much one turn can use. The computer runs at most 16 turns at once, and refuses more. A turn fails when a repository's source is larger than 1 GiB compressed or 4 GiB unpacked, or when the turn and the instance send each other more than 256 MiB.

usine doesn't read, copy, or send your sign-in. It also removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and their base URL variables from the harness's environment, so a key in your shell never replaces your plan.

## Files on your computer

`usine computer` keeps its files in a folder under `~/.usine/computer`, with its own folder for each instance address, including the scheme and port. The first log line has the path in `data`. The folder has the computer's ID, one folder per conversation, and one copy of each repository's source, which a newer revision replaces. To remove them, stop the command and delete the folder. The next start then adds a new computer.

## Stop using a computer

Stop the command with Ctrl+C. To also remove the computer from the instance, send `DELETE /api/computers/<computer ID>`. Revoking the token on **Tokens** closes the connection too.
