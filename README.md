# Agent Arena collector

Sends what your coding agents are doing, **never what they say**, to an
[Agent Arena](#what-is-agent-arena): a live game view where every agent session is an
animated hero that works, waits for you, levels up and competes.

This repository is the part that runs on your machine, published so you can read exactly what
it does before you install it. It has no dependencies; Node 22 or later is all it needs.

| Harness | How | Status |
|---|---|---|
| Claude Code | plugin (async hooks) | tested end to end against a real Claude Code session |
| Codex | `~/.codex/hooks.json` lifecycle hooks; `notify` or a session-file watcher for older versions | checked against Codex's source, not yet run against a live install |
| Cursor | `~/.cursor/hooks.json`: session start/end, after-hooks, stop | checked against Cursor's own hooks example and documented payloads; not yet run inside Cursor itself |

## Connect your agents

The collector is one small script (`arena-hook.mjs`) that every harness calls. It
exits instantly, prints nothing and never blocks your agent. If the arena is not running, events
wait in `~/.agent-arena/queue.jsonl` and arrive with the next one.

### Claude Code: a plugin

```text
/plugin marketplace add Japetto8/agent-arena-collector
/plugin install agent-arena@agent-arena
```

Or try it without installing: `claude --plugin-dir /path/to/agent-arena-collector`.

The plugin registers **async** hooks only (SessionStart/End, UserPromptSubmit, Pre/PostToolUse,
PostToolUseFailure, Notification, Stop, StopFailure, SubagentStart/Stop), so it can never
slow a turn down or answer a permission prompt. Its mapping was checked against real hook
payloads from a headless Claude Code run.

### Codex

Codex has Claude-style lifecycle hooks (`~/.codex/hooks.json`, on by default in current
versions), and the same hook script reads them:

```bash
node setup.mjs codex           # shows the hooks.json it would write
node setup.mjs codex --write   # writes it (backs up any existing file, keeps your hooks)
```

Restart Codex and approve the new hooks when it asks (`/hooks`). Codex only runs hooks you
have reviewed.

Older Codex without hooks: use `notify` (turn ends only) or the session-file watcher (live
tools). Use one of the three, not several, or turns count more than once:

```bash
node setup.mjs codex-notify --write   # adds notify to ~/.codex/config.toml
node codex-watch.mjs                  # or: tail ~/.codex/sessions, no config
```

### Cursor

```bash
node setup.mjs cursor --write  # merges hooks into ~/.cursor/hooks.json
```

Only observing hooks are installed: `sessionStart`, `sessionEnd`, the *after* hooks and `stop`. Cursor's *before* hooks are permission gates, and an
observer has no business answering one.

### Who you are, and where the arena is

```bash
node setup.mjs config --url http://127.0.0.1:4747 --user ada --team platform
node setup.mjs status          # the server, your token, and each harness: set up here? heard from?
```

Everything can also be set with environment variables: `ARENA_URL`, `ARENA_USER`, `ARENA_TEAM`,
`ARENA_TOKEN`, `ARENA_PRIVACY`, and `ARENA_ENABLED=0` to pause without uninstalling.

## Nudges on your phone

Get a notification when one of your agents has been waiting on you for a while:

```bash
node setup.mjs nudge https://ntfy.sh/<a-hard-to-guess-topic>   # --after 90 to change the 2-minute wait
node setup.mjs nudge --test    # send one now
node setup.mjs nudge --off
```

Subscribe to the same topic in the free [ntfy](https://ntfy.sh) app. Slack, Teams and Discord
webhook URLs work too. The setting lives on the arena server against your token (on a solo arena, which only your machine can reach, your name is enough),
and messages carry the hero, harness and repo only.

## Privacy: what leaves your machine

**Names and verdicts, never content.** An event carries your arena username, the harness, a
session id, the repo folder name and branch, and things like `{ category: "test", ok: false }`.

- **Never sent:** prompts, model replies, command lines, file paths, file contents, tool output.
- Shell commands are classified **on your machine** (`classify.mjs`): `npm test` becomes
  `test` and `git commit` becomes `commit`. The command itself is dropped, along with any secrets
  in its environment variables.
- Whether tests passed comes from the exit code. The output is only read, locally, when a pipe
  hides the exit code (`npm test | tail`), and only the boolean is kept.
- `ARENA_PRIVACY=hashed` replaces repo names with a short hash and drops branch names, for
  client work.
- `ARENA_DEBUG_LOG=/tmp/arena.jsonl` writes exactly what would be sent, so you can check.

The tests enforce this: `test/collector.test.mjs` feeds payloads containing secrets through
every normalizer and fails if any of them come out the other side.

## Jump to an agent's terminal (optional)

Click a hero in the arena and its terminal comes to the front. This needs a small helper on your
machine, because a web page cannot reach your windows:

```bash
node focus.mjs           # leave it running; the arena shows a "go to terminal" button once it sees it
node focus.mjs --list    # the sessions it knows and how it would focus each
```

How it works: when a session starts or gets a prompt, the hook notes which terminal it runs in
(tmux pane, terminal app, tty, folder) in `~/.agent-arena/whereabouts.json`, on this machine
only. Nothing about your windows or paths is ever sent to the arena. The helper listens on
`127.0.0.1:4748`, answers only pages from your arena's address (`url` in your config, plus
`ARENA_FOCUS_ORIGINS`), and can only focus a terminal it already knows.

| Terminal | How | Status |
|---|---|---|
| tmux (any OS) | selects the window and pane | tested |
| iTerm2, Terminal.app (macOS) | AppleScript; macOS asks once to allow automation | not yet run on a Mac |
| WezTerm, kitty | their CLIs (`kitty` needs `allow_remote_control`) | not yet run |
| VS Code | brings the window for the folder forward | not yet run |

Turn the note-taking off with `ARENA_WHEREABOUTS=0`.

## The protocol

Everything this collector sends is a protocol-v1 event, defined in full in
[`protocol.mjs`](protocol.mjs): ten event types and eight `data` keys, all short labels or
booleans. The tests check every event the normalizers produce against it. Any server that
accepts these events on `POST /api/events` can be an arena.

## Development

```bash
npm test     # unit tests, plus the real hook script against a stand-in server
```

## What is Agent Arena?

The arena itself (the server, the game and the hosted team arenas) is a separate project.
This collector works with any server that speaks the protocol above.

## Licence

MIT. See [LICENSE](LICENSE).
