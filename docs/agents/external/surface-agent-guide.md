# Working with an app through AI

**English** · [한국어](surface-agent-guide.ko.md)

This page works for **any app built on SUDOKE**. What a particular app can do is in its catalog, a manual the app itself publishes and keeps up to date.

| | For | What you do |
|---|---|---|
| [Part 1. With a prompt](#part-1-with-a-prompt) | any AI tool that can call web addresses | paste one message |
| [Part 2. With MCP](#part-2-with-mcp) | tools that support MCP | enter an address and a token once |

## Part 1. With a prompt

You need the **address of the app** (such as `http://our-server:3000`) and **your user name**.

**Step 1. Send the first message.** Copy this, fill in the `<…>` parts and paste it. Once is enough: the AI then teaches itself how the system works.

```text
You are an agent who does <the task> for me in my system.
- Server: <address of the app>
- Account: <user name>. Ask me for the password when you need it.

Steps:
1. Log in (POST /api/auth/login). Send the token from the answer with every later request.
2. Read the manual (GET /api/catalog) from beginning to end. Everything this account can do is in it:
   commands, queries, state rules, operating notes. What is not in it cannot be done with this account.
3. Do the task.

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
instead. The AI cannot go beyond your rights, and everything it does is recorded: who asked, and which agent acted.

**Do not write a password into the prompt.** Prompts are stored and shared. In a group chat, use a temporary account or a **delegation token**: a key for certain tasks and
a certain time, issued in the app.

## Part 2. With MCP

Tools such as Claude Desktop, Claude Code and Codex connect directly. The tool receives commands, queries, rules and your rights by itself, so no first message is needed. It
also loads details only when it needs them, which leaves more room in the conversation.

- **Address**: `http://<address of the app>/mcp`
- **Authentication**: the header `Authorization: Bearer <token>`
- **Token**: use a **delegation token** from the app. A login token expires soon (12 hours by default). A delegation lasts as long as you decide and ends at once when you revoke it. **Queries,
  too, work only if the delegation lists them**, so choose what the agent has to see as well.

Most tools take the settings in this form; see the manual of yours:

```json
{
  "mcpServers": {
    "sudoke": {
      "url": "http://our-server:3000/mcp",
      "headers": { "Authorization": "Bearer <token>" }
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
