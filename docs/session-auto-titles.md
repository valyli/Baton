# Automatic Session titles

Claude Code writes an `ai-title` row only for VS Code sessions. CLI sessions and the
`claude -p` sessions Baton starts get none, so their name was the first prompt. The
Bridge now gives those sessions a short title once, after the first turn.

## How a title is made

- Source: the first real prompt (IDE context and other tagged blocks removed, up to 1500
  characters) plus the assistant text that follows it (up to 600 characters). Tool calls
  and tool output are never sent.
- Command: the local `claude -p --settings '{"disableAllHooks":true}' --strict-mcp-config
  --no-session-persistence --tools "" --setting-sources user --output-format json --max-turns 1
  --system-prompt <instructions>`, run from the home directory with the parent CC session
  variables removed and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`
  set. A title is a few hundred input tokens (about $0.001–0.005 with Opus); auto-memory alone
  would add ~18K. `--bare` is not used: it accepts only `ANTHROPIC_API_KEY`/`apiKeyHelper` for
  Anthropic auth, so subscription (OAuth) logins would always fail.
- Model: whatever the user's Claude Code is set to use (`~/.claude/settings.json`,
  Bedrock/Vertex variables, login). Baton holds no model ID, so a retired model is fixed by
  updating Claude Code, not Baton. `titleModel` in `~/.baton-bridge/config.json` optionally
  passes `--model <value>`; `"autoTitles": false` turns the feature off.
- Language: the title follows the conversation language (at most 20 Chinese characters or 8
  English words). The Bridge keeps the first line, strips quotes, `Title:` prefixes and
  trailing punctuation, and caps it at 60 characters.

## When

- Live: the watcher offers a session after each read. A session that already has a
  `custom-title` or `ai-title`, or already has a Baton title, is skipped. A rename or `ai-title`
  that arrives while the session is queued or its title is being generated drops the auto title. With no reply text
  yet, the Bridge waits until the file has not changed for 20 seconds.
- Backfill: 60 seconds after start, untitled root Claude sessions active in the last 30 days
  are queued newest first, reusing the boot catalog scan. Live sessions jump the queue.
- One title at a time, 2 seconds apart for backfill.

## Storage and display

Titles go in `~/.baton-bridge/session-titles.json` (`{ "titles": { "<id>": { "title", "at" } } }`,
mode 0600), never in the CC transcript, so the Bridge never races a running CC writing it.
Order everywhere: `custom-title` (rename) > `ai-title` > Baton title > `summary` > first prompt.

A new title is posted to `POST /api/bridge/session-title` with `auto: true`. The server patches
the `preview` as for a rename and sends `session_title_changed` (with `auto: true`) to every app
connection. An open Session takes it only if it is not showing a rename.

## Failures

A failed call (bad `titleModel`, no login, timeout) leaves the first prompt as the name. The
session stays queued and the Bridge retries after 1, 2, 4 minutes, then every 5 minutes. While
failing it rereads config.json every minute, so a changed `titleModel` is retried within a minute. A new error is logged and sent to `POST /api/bridge/title-status`
(`{ deviceName, ok: false, error, failures, since }`), stored on the `DEV#` row as `titleStatus`
and returned by `GET /api/bridge/devices`. Settings → Session titles shows it per device. The
first success sends `{ ok: true }`, which clears it. Full catalog syncs carry the current status
too, because they rewrite the `DEV#` row. A session whose call keeps returning an empty title is
dropped after three tries.

## Verification

```sh
node --test test/bridge/session-titles.test.mjs test/frontend/session-auto-title-app.test.mjs
python3 -m pytest test/server/test_session_rename.py -q
```
