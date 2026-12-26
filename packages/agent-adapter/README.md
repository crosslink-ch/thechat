# thechat-agent

Run Claude Code, OpenCode or another ACP agent on your computer and talk to it from TheChat. It connects out to your server. You do not need a public URL for your computer.

## Setup

Install Node 22 or later. Sign in to your agent and check it works in your project. In TheChat choose **Add bot**, then **Claude Code, OpenCode or another agent**, and copy the command it shows. Run it in your project folder (macOS, Linux or WSL). It looks like this:

```sh
curl -fsSo ~/thechat-agent.mjs https://chat-api.example.com/agent/thechat-agent.mjs
THECHAT_BASE_URL=https://chat-api.example.com \
  THECHAT_BOT_TOKEN=bot_... \
  THECHAT_ALLOWED_USERS=you@example.com \
  node ~/thechat-agent.mjs claude
```

Keep the token private. For regular use put the three variables in a file outside your project, set its permissions to `600` and use `--env-file`. Only download the script from a server you trust.

## Commands

```text
thechat-agent claude [options] [-- extra claude flags]
thechat-agent opencode [options] [-- extra opencode flags]
thechat-agent acp [options] -- command [args...]
```

Use `node ~/thechat-agent.mjs` in place of `thechat-agent` for the download. `opencode` runs `opencode acp`. Options: `--cwd <dir>` selects the project (default: current directory), `--env-file <path>` loads settings, and `--help` prints usage. Shell settings take precedence.

DM the bot or mention it in a channel. Each top-level message starts a new session. Reply in the thread to continue it, even after a restart. In a channel the bot ignores follow-ups addressed only to someone else. Send `stop` in the thread to cancel a turn.

## Access

**Anyone you allow can use the agent with your files and login.** Start with only your own email. The list is required: use comma-separated workspace emails or user IDs. `*` allows everyone in the bot's workspaces. Anyone in a channel can see the replies, and earlier thread messages can become context. Use a DM for private work.

The agent keeps its own permissions. The adapter does not grant extra access. To let Claude Code edit files, start it with `claude -- --permission-mode acceptEdits`. For OpenCode, set what it may not do to `deny` instead of `ask` in `opencode.json`: a declined `ask` ends its turn, while after a `deny` it carries on another way. It cannot relay approval prompts yet and declines ACP permission requests. It can tell the agent about attachment names, but it does not open files from chat.

## Keep it running

Your computer must be on. Run one copy per bot. It catches up on up to 24 hours of missed messages, but skips old messages on the first start. Pending messages, replies and session IDs stay in `$XDG_STATE_HOME/thechat-agent` (default `~/.local/state/thechat-agent`).

Example `~/.config/systemd/user/thechat-agent.service` on Linux. Adjust the paths so the service can find Node and the agent.

```ini
[Unit]
Description=TheChat agent

[Service]
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin
ExecStart=/usr/bin/node %h/thechat-agent.mjs claude --cwd %h/project --env-file %h/.config/thechat-agent.env
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload` and `systemctl --user enable --now thechat-agent`.

## Tests

Run `python3 scripts/test.py agent-adapter` from the repository root. The live test needs loopback Redis and a dedicated local `DATABASE_URL` ending in `_test` or `_e2e`, with the API migrations and `queue:setup` applied. It starts a worker, so do not share that database with other suites.
