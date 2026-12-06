# night-owl-claude

Start a long Claude Code job, go to bed. When **every** session has finished, the PC shuts down. Start it tomorrow and continue.

Works for Claude Code in the terminal, the desktop app (Code tab) and IDE extensions: they all read `~/.claude/settings.json` hooks. Zero dependencies, just Node 18+.

## Use

```sh
git clone https://github.com/sinfoo/night-owl-claude && cd night-owl-claude
node night-owl.mjs install     # one time: adds hooks to ~/.claude/settings.json (backup kept)
node night-owl.mjs on          # arm it, before bed
```

Restart already-running Claude sessions once after `install` so they load the hooks. Optional: `npm link` gives you a `night-owl` command.

| Command | Does |
|---|---|
| `on` | Arm. Starts a background watcher. |
| `off` | Disarm. |
| `cancel` | Disarm and abort a shutdown already counting down. |
| `status` | Armed? Hooks installed? How many sessions busy? |
| `install` / `uninstall` | Add / remove the hooks (other hooks untouched). |

## How it works

1. Hooks (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`) mark a session busy; `Stop` and `SessionEnd` clear it. Markers live in `~/.night-owl/sessions/`.
2. The watcher, once armed, waits until it has seen Claude work, then until **no** session is busy for 3 minutes (covers background tasks that wake Claude again).
3. It runs `shutdown /s /t 60`. Any new activity during the countdown aborts it. One-shot: it disarms after shutting down.

Arm it *after* starting work, or before, both fine. Armed with no Claude activity ever seen = never shuts down.

## Safety

- Shutdown **force-closes other apps** (Windows `/t` implies `/f`). Save other work first.
- A crashed session leaves a stale marker; it is ignored after 60 min without activity. A single tool call (build, test run) silent for >60 min would look idle: raise `NIGHT_OWL_STALE_MIN`.
- Plain Claude chat in the browser/desktop Chat tab cannot be detected, only Claude Code.
- Windows is the tested target. Linux/macOS call `shutdown -h +N`, which usually needs root.

## Settings (env vars)

`NIGHT_OWL_GRACE_SEC` (180), `NIGHT_OWL_COUNTDOWN_SEC` (60), `NIGHT_OWL_STALE_MIN` (60), `NIGHT_OWL_POLL_SEC` (10), `NIGHT_OWL_DRY=1` (log instead of shutting down). Log: `~/.night-owl/night-owl.log`.

`npm test` runs a dry-run self-check.

MIT
