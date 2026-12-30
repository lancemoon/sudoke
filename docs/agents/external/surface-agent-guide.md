# Working with an app through AI

**English** · [한국어](surface-agent-guide.ko.md)

This page is for apps built on SUDOKE that keep the usual addresses: `/api/…` and `/mcp`. If yours has others, its start page says so. What an app can do is in its catalog, a manual the app itself publishes and keeps up to date.

| | For | What you do |
|---|---|---|
| [Part 1. With a prompt](#part-1-with-a-prompt) | any AI tool that can call web addresses | paste one message |
| [Part 2. With MCP](#part-2-with-mcp) | tools that support MCP | enter an address and a token once |

You need two things for either way:

- the **address of the app**, such as `http://our-server:3000`
- a **delegation token**: a key for certain tasks and a certain time, issued in the app. Choose what the agent may do **and what it may read**: it sees only what the delegation lists. It ends on the day you set, or
  at once when you revoke it.

**Never give an agent your password or your own login.** It would have all your rights, and the record could not tell the two of you apart.

## Part 1. With a prompt

**Step 1. Send the first message.** Copy this, fill in the `<…>` parts and paste it. Once is enough: the AI then teaches itself how the system works.

```text
You are an agent who does <the task> for me in my system.
- Server: <address of the app>
- Token: <delegation token>. Send it with every request, as the header "Authorization: Bearer <token>".

Steps:
1. Read the manual (GET /api/catalog) from beginning to end. Everything this token can do is in it:
   commands, queries, state rules, operating notes. What is not in it cannot be done with this token.
2. Do the task.

Rules:
- A refusal is guidance, not a failure. Read reason (why) and recovery (what next), and decide yourself.
- With every write send the contract from the manual and a new requestKey. If no answer arrives, send it
  again with the same requestKey.
- Try every write with dryRun:true first, and ask me before doing anything that needs my judgment.
```

**Step 2. Say what you want, or attach a file.** What the AI registers appears in the app right away.

| To | Say |
|---|---|
| enter a spreadsheet | (attach it) "Register what is in this spreadsheet. Ask me first where you are not sure." |
| file a mail or a chat | "Record this in the system:" and paste the text |
| get a summary | "Summarize last month's records by topic." |
| get a tool for the team | "Build a screen that shows our team the current status at a glance." |

**If the AI asks back**, answer in plain words. "I don't know" is fine too.

**If something went wrong**, find the record in the app's **history** and choose **undo**. If it cannot be undone, the app says why and what to do
instead. The AI cannot go beyond its delegation, nor beyond your rights, and everything it writes is recorded: who asked, and which agent acted.

**A prompt is stored, and may be shared.** Whoever has the token can use it. Keep the delegation small and short, leave it out of group chats, and revoke it when the task is done.

## Part 2. With MCP

Tools such as Claude Desktop, Claude Code and Codex connect directly. The tool receives commands, queries, rules and your rights by itself, so no first message is needed. It
also loads details only when it needs them, which leaves more room in the conversation.

- **Address**: `http://<address of the app>/mcp`
- **Authentication**: the header `Authorization: Bearer <token>`
- **Token**: the delegation token

Most tools take the settings in this form; see the manual of yours:

```json
{
  "mcpServers": {
    "sudoke": {
      "url": "http://our-server:3000/mcp",
      "headers": { "Authorization": "Bearer <delegation token>" }
    }
  }
}
```

The tool then lists what **this token** may do. A change of rights shows the next time it asks for the list.

| Tools | For |
|---|---|
| `cmd_*`, `query_*` | the commands and queries of the app |
| `catalog`, `command_contract` | the whole manual; the exact input of one command |
| `catalog_status`, `catalog_changes` | whether the manual changed, and how |
| `batch` | several commands at once; if one is refused, none happens |
| `undo_status`, `undo_preview`, `undo_execute` | undo: look first, then confirm |

An app decides which of these it offers, so some may be missing.
