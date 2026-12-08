<p align="center">
  <img src="assets/banner.webp" alt="A purple owl asleep on a branch under a crescent moon" width="100%">
</p>

<h1 align="center">
  <img src="assets/logo.png" alt="" width="96"><br>
  night-owl-claude
</h1>

<p align="center">
  <b>Start a long Claude Code job. Go to bed. Your PC shuts down, or sleeps, when every session is done.</b>
</p>

<p align="center">
  <img alt="zero dependencies" src="https://img.shields.io/badge/dependencies-0-9b5cff?style=flat-square">
  <img alt="node 18+" src="https://img.shields.io/badge/node-18%2B-7c3aed?style=flat-square">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows-6d28d9?style=flat-square">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-c79bff?style=flat-square">
</p>

<p align="center">
  <img src="assets/ui-off.png" alt="Night Owl switched off: PC stays on" width="32%">
  <img src="assets/ui-active.png" alt="Night Owl active, watching 2 sessions" width="32%">
  <img src="assets/ui-countdown.png" alt="Night Owl counting down to shutdown" width="32%">
</p>

<p align="center"><sub>Off &nbsp;·&nbsp; Active, watching your sessions &nbsp;·&nbsp; Everything finished, counting down to sleep</sub></p>

## Why

Claude is halfway through a big refactor and it is 1 am. You either stay up or leave the PC on all night. Night Owl waits for the **last** session to finish, then shuts the machine down or puts it to sleep, your choice. Tomorrow you resume the sessions.

It works wherever Claude Code runs: terminal, desktop app (Code tab) and IDE extensions. They all read the same hooks from `~/.claude/settings.json`.

## Quick start

**As an app (Windows).** Download `night-owl.exe` from the [latest release](https://github.com/sinfoo/night-owl-claude/releases/latest) and double-click it. Or build it yourself:

```sh
git clone https://github.com/sinfoo/night-owl-claude
cd night-owl-claude
npm run build                # creates dist/night-owl.exe (needs Node 25.5+ to build)
```

`night-owl.exe` is everything in one file: the panel, the watcher and the hook handler. Double-click opens the panel in its own window. No browser tab, no console, no internet access (unless you turn on the phone ping); fonts and images are inside the exe. Press **Install** in the Hooks tile the first time, then flip the switch before bed.

Move the exe wherever you like. The next time you open it, it re-points the hooks to its new location.

**From source (any OS with Node 20+).**

```sh
node night-owl.mjs install   # once: adds the hooks (your settings are backed up)
node night-owl.mjs ui        # opens the panel
```

> Restart Claude sessions that were already open when you installed, so they load the hooks.

Prefer the terminal? `node night-owl.mjs on` does the same as the switch.

## The panel

| Indicator | Meaning |
|---|---|
| **Off** | Nothing happens. PC stays on. |
| **Active** · Waiting for Claude | Armed, but no session has worked yet. It will never shut down an idle PC you just armed. |
| **Active** · Watching N sessions | Claude is working. Go to sleep. |
| **Active** · Waiting on background tasks | Claude ended its turn with background tasks pending and the PC is still working. Nothing happens until they report back or the PC goes quiet. |
| **Active** · PC is quiet | Tasks never reported back, but nothing is running any more. Timer runs. |
| **Active** · All quiet | Every session finished. A 3 minute grace timer runs in case one wakes up again. |
| **Shutdown** / **Sleep** / **Hibernate** | Counting down (60 s). Flip the switch off to cancel. |

**Shut down, Sleep or Hibernate.** Pick with the three buttons under the switch. Shut down closes everything. Sleep keeps your apps and sessions open and wakes in seconds. Hibernate saves them to disk and powers off completely.

**Options** (fold-out under the buttons):

- **Latest by.** A time such as `04:00`. When it comes, the PC acts even if Claude is still working or something is stuck. Only turning the switch off stops it.
- **Phone ping.** Type a topic name, subscribe to the same name in the free [ntfy](https://ntfy.sh) app, and your phone hears it when the countdown starts or the deadline hits. A test ping is sent when you set it. Anyone who knows the topic name can read the pings, so pick one that is hard to guess.
- **Measure idle PC.** Leave the PC alone for a minute. Night Owl measures its resting load and sets "working" to 15 points above it, so a VM or chat app in the background is not mistaken for work.

**Last run.** The second fold-out is the morning report: when it armed, every change it saw (sessions, load), and how the night ended.

## Commands

| Command | Does |
|---|---|
| `ui` | Open the panel (the exe does this when double-clicked). |
| `on` / `off` | Arm / disarm from the terminal. |
| `mode shutdown` / `mode sleep` / `mode hibernate` | Choose what happens when Claude finishes. |
| `deadline 04:00` / `deadline off` | Act at this time at the latest, whatever Claude is doing. |
| `notify <topic>` / `notify off` | Phone ping through ntfy.sh. Sends a test ping. |
| `calibrate` | Measure the idle PC for a minute and set the "working" thresholds. |
| `report` | What happened in the last run. |
| `cancel` | Disarm and abort a shutdown that is already counting down. |
| `status` | Armed? Hooks installed? How many sessions are working? |
| `install` / `uninstall` | Add / remove the hooks. Your other hooks are left alone. |

## How it works

```
Claude session ──hook──▶ ~/.night-owl/sessions/<id>      (busy marker)
                              │
                 watcher polls every 10 s
                              │
        no markers for 3 min ─┴─▶ shutdown /s /t 60 ──▶ new activity? abort
```

1. `UserPromptSubmit`, `PreToolUse` and `PostToolUse` hooks mark a session busy. `Stop` and `SessionEnd` clear it.
2. The switch starts a small background watcher. It waits until it has seen Claude work, then until **no** session has been busy for 3 minutes.
3. A turn that ends while background work is still running does not count as finished. The `Stop` hook reads the session transcript: background tasks started, minus those that reported back, is what is still running. Such a session keeps the PC awake only while the PC is actually busy (average CPU or GPU load), so a forgotten wait-loop cannot block the night.
4. It asks the OS to shut down with a 60 second timer (in Sleep mode it counts down itself, then suspends). Any new Claude activity in that window aborts it. After a real shutdown it is disarmed, so the next boot is normal.

The whole thing is one file, [`night-owl.mjs`](night-owl.mjs), plus [`ui.html`](ui.html). No dependencies. The exe is the same code packed with Node's single-executable support; the window is drawn by the Edge runtime that ships with Windows.

## Good to know

- **Other apps are force-closed** by the shutdown. Save your work in them first.
- **Claude Code only.** Plain chat in the browser or the desktop Chat tab cannot be detected.
- **Leftover background tasks.** Wait-loops and dev servers that Claude started and forgot never report back. They only hold the PC awake while it is really working: once average load stays under 20% CPU and 20% GPU for 10 minutes, they are ignored. The panel shows the live load. Tune with `NIGHT_OWL_BUSY_CPU`, `NIGHT_OWL_BUSY_GPU` and `NIGHT_OWL_QUIET_MIN`.
- **A job that barely uses the PC** (waiting on a remote server, a download) looks quiet. Raise `NIGHT_OWL_QUIET_MIN` for those nights.
- **Crashed sessions** leave a stale marker. It is ignored after 60 minutes without activity. One tool call that stays silent for longer than that (a huge build) would look finished: raise `NIGHT_OWL_STALE_MIN`.
- **Hibernate needs hibernation enabled** in Windows (`powercfg /a` lists it). If it is off, nothing happens.
- **The panel is local only.** Nothing is fetched from the internet. The one outgoing call is the phone ping to ntfy.sh, and only if you set a topic. It talks to itself on `127.0.0.1`, and every action needs a token that only the page knows.
- **Closing the panel does not disarm.** The watcher runs on its own; the panel is only the remote control.
- **The exe is unsigned** and about 100 MB (it carries the Node runtime).
- **Windows is the tested target.** Linux and macOS call `shutdown -h`, which usually needs root.

## Settings

Environment variables, read when you arm:

| Variable | Default | Meaning |
|---|---|---|
| `NIGHT_OWL_GRACE_SEC` | `180` | Idle time before the countdown starts |
| `NIGHT_OWL_COUNTDOWN_SEC` | `60` | OS shutdown timer |
| `NIGHT_OWL_STALE_MIN` | `60` | Age at which a silent session counts as dead |
| `NIGHT_OWL_QUIET_MIN` | `10` | Calm minutes after which pending background tasks are treated as leftovers |
| `NIGHT_OWL_BUSY_CPU` / `NIGHT_OWL_BUSY_GPU` | `20` | Average load (%) that counts as "PC is working". Overrides the measured value. GPU needs `nvidia-smi` |
| `NIGHT_OWL_BG_MAX_MIN` | `480` | Hard cap on waiting for a background task |
| `NIGHT_OWL_PORT` | `4747` | Panel port |
| `NIGHT_OWL_DRY` | off | Set to `1` to log instead of shutting down |

Log file: `~/.night-owl/night-owl.log`. Try it safely first with `NIGHT_OWL_DRY=1`.

## Development

```sh
npm test   # dry-run self-check: hooks, watcher, panel API. Never shuts anything down.
```

<p align="center"><sub>MIT · sleep well</sub></p>
