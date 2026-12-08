#!/usr/bin/env node
// night-owl-claude: shut the PC down (or put it to sleep) once every Claude Code session has finished.
// Zero deps. Claude Code hooks (terminal, desktop app, IDE) write a per-session
// "busy" marker; a detached watcher acts when all markers are gone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import sea from 'node:sea';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = process.env.NIGHT_OWL_HOME || path.join(os.homedir(), '.night-owl');
const SESS = path.join(HOME, 'sessions');
const ARMED = path.join(HOME, 'armed.json');
const STATE = path.join(HOME, 'state.json'); // watcher progress, read by the UI
const CONF = path.join(HOME, 'config.json'); // { action: 'shutdown' | 'sleep' }
const LOG = path.join(HOME, 'night-owl.log');
const SETTINGS = process.env.NIGHT_OWL_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const SEA = sea.isSea(); // packaged as a single .exe (npm run build)
const SELF = SEA ? process.execPath : fileURLToPath(import.meta.url);
const self = (...args) => (SEA ? args : [SELF, ...args]); // argv to re-run ourselves
const asset = (name) => (SEA ? Buffer.from(sea.getAsset(name)) : fs.readFileSync(path.join(path.dirname(SELF), name === 'ui.html' ? '' : 'assets', name)));
const DRY = !!process.env.NIGHT_OWL_DRY;
const env = (k, d) => Number(process.env[k]) || d;
const GRACE = env('NIGHT_OWL_GRACE_SEC', 180) * 1000; // idle this long before countdown
const STALE = env('NIGHT_OWL_STALE_MIN', 60) * 60000; // ignore markers older than this (crashed sessions)
const BG_MAX = env('NIGHT_OWL_BG_MAX_MIN', 480) * 60000; // longest we wait on a background task that never reports back
const QUIET = env('NIGHT_OWL_QUIET_MIN', 10) * 60000; // PC calm this long = pending background tasks are leftovers
const BUSY_CPU = env('NIGHT_OWL_BUSY_CPU', 20); // average % over the quiet window that counts as working
const BUSY_GPU = env('NIGHT_OWL_BUSY_GPU', 20);
const COUNTDOWN = env('NIGHT_OWL_COUNTDOWN_SEC', 60); // OS shutdown timer, abortable
const POLL = env('NIGHT_OWL_POLL_SEC', 10) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => { try { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const readArmed = () => { try { return JSON.parse(fs.readFileSync(ARMED, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const action = () => { try { return JSON.parse(fs.readFileSync(CONF, 'utf8')).action === 'sleep' ? 'sleep' : 'shutdown'; } catch { return 'shutdown'; } };
const setAction = (a) => { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(CONF, JSON.stringify({ action: a === 'sleep' ? 'sleep' : 'shutdown' })); };

// ---- background tasks still running when a turn ends ----
// Claude can end its turn while a background command or async agent keeps working, then gets woken by its
// result. "Stop" alone is therefore not "finished". The transcript records each start (top-level
// toolUseResult.backgroundTaskId, or an async_launched agentId) and each end (a task-notification with a
// <status>). Started minus ended = still running.
function pendingTasks(transcript) {
  let raw;
  try { raw = fs.readFileSync(transcript, 'utf8'); } catch { return 0; }
  const boot = Date.now() - os.uptime() * 1000; // tasks from before the last boot died with it
  const running = new Set();
  for (const l of raw.split('\n')) {
    // unescaped quotes = real top-level fields, not text quoted inside a message
    const id = l.match(/"backgroundTaskId":"(\w+)"/)?.[1] ?? (l.includes('"status":"async_launched"') ? l.match(/"agentId":"(\w+)"/)?.[1] : undefined);
    if (id && Date.parse(l.match(/"timestamp":"([^"]+)"/)?.[1]) > boot) running.add(id);
    for (const n of l.matchAll(/<task-notification>(.*?)<\/task-notification>/g)) {
      if (/<status>\w+<\/status>/.test(n[1])) running.delete(n[1].match(/<task-id>(\w+)<\/task-id>/)?.[1]);
    }
  }
  return running.size;
}

// ---- hook: called by Claude Code, JSON event on stdin. Must be fast + silent. ----
function hook() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (raw += d)).on('end', () => {
    let e = {};
    try { e = JSON.parse(raw); } catch {}
    const id = String(e.session_id || 'unknown').replace(/[^\w-]/g, '');
    const f = path.join(SESS, id);
    try {
      fs.mkdirSync(SESS, { recursive: true });
      const waiting = e.hook_event_name === 'Stop' && pendingTasks(e.transcript_path);
      if (waiting) fs.writeFileSync(f, `bg ${waiting}`); // turn over, background work is not
      else if (e.hook_event_name === 'Stop' || e.hook_event_name === 'SessionEnd') fs.rmSync(f, { force: true });
      else fs.writeFileSync(f, String(Date.now())); // mtime = last activity
    } catch {}
  });
}

// ---- busy sessions = fresh markers. `bg` = how many of them only wait on background tasks ----
function sessions() {
  let n = 0;
  let bg = 0;
  let files = [];
  try { files = fs.readdirSync(SESS); } catch {}
  for (const f of files) {
    const p = path.join(SESS, f);
    try {
      const waiting = fs.readFileSync(p, 'utf8').startsWith('bg');
      if (Date.now() - fs.statSync(p).mtimeMs >= (waiting ? BG_MAX : STALE)) { fs.rmSync(p, { force: true }); continue; }
      n++;
      if (waiting) bg++;
    } catch {}
  }
  return { n, bg };
}
const busy = () => sessions().n;

// ---- OS shutdown / sleep ----
function osShutdown() {
  if (DRY) return log('[dry] shutdown requested');
  const msg = 'night-owl-claude: all Claude sessions finished. Run "night-owl cancel" to abort.';
  if (process.platform === 'win32') spawnSync('shutdown', ['/s', '/t', String(COUNTDOWN), '/c', msg]);
  else spawnSync('shutdown', ['-h', `+${Math.max(1, Math.ceil(COUNTDOWN / 60))}`, msg]); // ponytail: may need root on linux/mac
}
function osAbort() {
  if (DRY) return log('[dry] shutdown aborted');
  if (process.platform === 'win32') spawnSync('shutdown', ['/a']);
  else spawnSync('shutdown', ['-c']);
}

function osSleep() {
  if (DRY) return log('[dry] sleep requested');
  // SetSuspendState('Suspend') sleeps even when hibernation is on (rundll32 powrprof would hibernate instead)
  if (process.platform === 'win32') spawnSync('powershell', ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"], { windowsHide: true });
  else if (process.platform === 'darwin') spawnSync('pmset', ['sleepnow']);
  else spawnSync('systemctl', ['suspend']);
}

// ---- is the PC doing real work? ----
// A session that ended its turn with background tasks pending only matters while something is running.
// Leftover wait-loops ("until grep DONE build.log; do sleep 60; done") never exit and never report back,
// so the transcript cannot tell a live job from a dead one. System load can.
let cpuPrev = os.cpus().map((c) => c.times);
let gpuOk = true;
function load() {
  if (process.env.NIGHT_OWL_LOAD_FILE) { // self-check hook: file holds "cpu gpu"
    try { const [cpu, gpu] = fs.readFileSync(process.env.NIGHT_OWL_LOAD_FILE, 'utf8').trim().split(/\s+/).map(Number); return { cpu, gpu }; }
    catch { return { cpu: 0, gpu: 0 }; }
  }
  const now = os.cpus().map((c) => c.times);
  let idle = 0;
  let total = 0;
  now.forEach((t, k) => {
    for (const f in t) total += t[f] - (cpuPrev[k]?.[f] ?? 0);
    idle += t.idle - (cpuPrev[k]?.idle ?? 0);
  });
  cpuPrev = now;
  const cpu = total > 0 ? Math.round(100 * (1 - idle / total)) : 0;
  let gpu = null;
  if (gpuOk) { // ponytail: NVIDIA only; machines without nvidia-smi are judged on CPU alone
    const r = spawnSync('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (r.status === 0) gpu = Math.max(0, ...r.stdout.trim().split(/\s+/).map(Number).filter(Number.isFinite));
    else gpuOk = false;
  }
  return { cpu, gpu };
}

// ---- watcher (detached background process) ----
async function watch() {
  // arm() owns armed.json; the watcher never writes it, so a quick off cannot be undone by a late-starting watcher
  const armed = () => readArmed()?.pid === process.pid;
  const started = Date.now();
  const samples = []; // load over the last QUIET window; averaged so one spike does not reset the clock
  let seen = false; // only act after we saw Claude work since arming
  let idleSince = null;
  let view = {};
  let lastKey = '';
  // true while any session is mid-turn, or waits on background tasks while the PC is still working
  const check = () => {
    const now = Date.now();
    const { n, bg } = sessions();
    samples.push({ t: now, ...load() });
    while (samples[0].t < now - QUIET) samples.shift();
    const avg = (f) => Math.round(samples.reduce((s, x) => s + (x[f] || 0), 0) / samples.length);
    const cpu = avg('cpu');
    const gpu = samples.at(-1).gpu == null ? null : avg('gpu');
    const quiet = now - started >= QUIET && cpu < BUSY_CPU && (gpu ?? 0) < BUSY_GPU;
    const isBusy = n - bg > 0 || (bg > 0 && !quiet);
    const key = `active=${n - bg} waiting=${bg} quiet=${quiet}`;
    if (key !== lastKey) { log(`${key} cpu=${cpu}% gpu=${gpu ?? 'n/a'}% -> ${isBusy ? 'busy' : 'idle'}`); lastKey = key; }
    view = { cpu, gpu, quiet };
    return isBusy;
  };
  const put = (shutdownAt = null) => { try { fs.writeFileSync(STATE, JSON.stringify({ seen, idleSince, shutdownAt, ...view })); } catch {} };
  log(`armed pid=${process.pid}`);
  while (armed()) {
    if (check()) { seen = true; idleSince = null; }
    else if (seen) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= GRACE) {
        const act = action(); // shutdown uses the OS timer (visible, abortable); sleep has none, so we count down ourselves
        if (act === 'shutdown') osShutdown();
        log(`countdown started (${act})`);
        const end = Date.now() + COUNTDOWN * 1000;
        put(end);
        let aborted = false;
        while (Date.now() < end + (act === 'shutdown' ? 5000 : 0)) { // shutdown: stay alive past the OS timer so we can still abort it
          await sleep(Math.min(2000, POLL));
          if (!armed() || check()) { if (act === 'shutdown') osAbort(); aborted = true; break; }
        }
        if (!aborted) {
          fs.rmSync(ARMED, { force: true }); // one-shot: disarmed at next boot or wake
          log(act === 'sleep' ? 'going to sleep' : 'shutting down');
          if (act === 'sleep') osSleep();
          return;
        }
        log('countdown aborted: activity or disarm');
        idleSince = null;
        continue;
      }
    }
    put();
    await sleep(POLL);
  }
  log('disarmed');
}

// ---- hook install into ~/.claude/settings.json ----
const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'];
const cmdLine = `${SEA ? '' : 'node '}"${SELF.replace(/\\/g, '/')}" hook`;
const isOurs = (h) => /night-owl(\.mjs|\.exe)?" hook$/.test(h?.command || '');

function editSettings(fn) {
  let s = {};
  if (fs.existsSync(SETTINGS)) {
    try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); }
    catch { throw new Error(`cannot parse ${SETTINGS}; fix it by hand first`); }
    if (!fs.existsSync(SETTINGS + '.night-owl.bak')) fs.copyFileSync(SETTINGS, SETTINGS + '.night-owl.bak');
  }
  s.hooks ??= {};
  fn(s.hooks);
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n');
}
const strip = (hooks, ev) => {
  hooks[ev] = (hooks[ev] || [])
    .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) }))
    .filter((g) => g.hooks.length);
  if (!hooks[ev].length) delete hooks[ev];
};
const install = () => editSettings((hooks) => {
  for (const ev of EVENTS) {
    strip(hooks, ev); // idempotent, also repairs a moved install path
    (hooks[ev] ??= []).push({ hooks: [{ type: 'command', command: cmdLine, timeout: 5 }] });
  }
});
const uninstall = () => editSettings((hooks) => EVENTS.forEach((ev) => strip(hooks, ev)));
const installed = () => {
  try { return Object.values(JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).hooks || {}).flat().some((g) => g.hooks?.some(isOurs)); }
  catch { return false; }
};

// ---- arm + status, shared by CLI and UI ----
function arm() {
  const a = readArmed();
  if (a && alive(a.pid)) return 'already armed';
  fs.mkdirSync(HOME, { recursive: true });
  fs.rmSync(STATE, { force: true });
  const p = spawn(process.execPath, self('watch'), { detached: true, stdio: 'ignore', windowsHide: true });
  p.unref();
  fs.writeFileSync(ARMED, JSON.stringify({ pid: p.pid, since: Date.now() }));
  return `armed (watcher pid ${p.pid}). PC ${action() === 'sleep' ? 'sleeps' : 'shuts down'} ${GRACE / 1000}s after all Claude sessions finish.`;
}
function status() {
  const a = readArmed();
  const armed = !!(a && alive(a.pid));
  let st = {};
  if (armed) try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  const { n, bg } = sessions();
  // the watcher decides what counts as busy (it knows the PC load); the panel only reports its verdict
  const eta = armed ? st.shutdownAt ?? (st.idleSince ? st.idleSince + GRACE + COUNTDOWN * 1000 : null) : null;
  return { armed, pid: a?.pid, hooks: installed(), action: action(), busy: n, waiting: bg, counting: armed && !!st.shutdownAt, eta, cpu: st.cpu, gpu: st.gpu, quietMin: QUIET / 60000, now: Date.now(), dry: DRY };
}

// ---- local web UI: 127.0.0.1 only, POSTs need the per-run token baked into the page ----
function ui() {
  const port = env('NIGHT_OWL_PORT', 4747);
  const url = `http://127.0.0.1:${port}`;
  const token = randomUUID();
  const assets = { '/logo.png': 'image/png', '/favicon.png': 'image/png', '/banner.webp': 'image/webp', '/fredoka.woff2': 'font/woff2', '/nunito.woff2': 'font/woff2' };
  const actions = { on: arm, off: () => fs.rmSync(ARMED, { force: true }), install, sleep: () => setAction('sleep'), shutdown: () => setAction('shutdown') };
  const open = () => {
    if (process.env.NIGHT_OWL_NO_OPEN) return;
    // Own chromeless window through the Edge runtime that ships with Windows: no browser tab, own profile.
    // Closing the window ends this process; the watcher is separate and keeps running.
    const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
      .map((d) => d && path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((f) => f && fs.existsSync(f));
    if (edge) {
      const args = [`--app=${url}`, '--window-size=500,740', `--user-data-dir=${path.join(HOME, 'window')}`, '--no-first-run', '--no-default-browser-check'];
      return spawn(edge, args, { stdio: 'ignore' }).on('exit', () => process.exit(0));
    }
    // ponytail: no Edge (linux/mac) falls back to the default browser; add a native webview if that matters
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  };
  // hooks installed but pointing at an old location (exe or repo moved): re-point them
  try { if (installed() && !fs.readFileSync(SETTINGS, 'utf8').includes(JSON.stringify(cmdLine).slice(1, -1))) install(); } catch {}
  const srv = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const json = (code, o) => send(code, 'application/json', JSON.stringify(o));
    try {
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) return json(403, { error: 'forbidden' }); // DNS rebinding
      const p = req.url.split('?')[0];
      if (req.method === 'GET' && p === '/') return send(200, 'text/html; charset=utf-8', asset('ui.html').toString().replace('__TOKEN__', token));
      if (req.method === 'GET' && Object.hasOwn(assets, p)) return send(200, assets[p], asset(p.slice(1)));
      if (req.method === 'GET' && p === '/api/status') return json(200, status());
      const name = p.startsWith('/api/') ? p.slice(5) : '';
      if (req.method === 'POST' && Object.hasOwn(actions, name)) {
        if (req.headers['x-night-owl'] !== token) return json(403, { error: 'forbidden' });
        actions[name]();
        return json(200, status());
      }
      json(404, { error: 'not found' });
    } catch (e) { json(500, { error: e.message }); }
  });
  srv.on('error', (e) => {
    if (e.code !== 'EADDRINUSE') throw e;
    console.log(`already running at ${url}`); open();
  });
  srv.listen(port, '127.0.0.1', () => { console.log(`Night Owl panel: ${url}  (closing it leaves the watcher running)`); open(); });
}

// ---- CLI ----
const cmds = {
  hook,
  watch: () => watch(),
  install() { install(); console.log(`hooks installed in ${SETTINGS}\nRestart running Claude sessions so they pick them up.`); },
  uninstall() { uninstall(); console.log('hooks removed'); },
  ui,
  on() {
    if (!installed()) console.log('warning: hooks not installed. Run: night-owl install');
    console.log(arm());
  },
  off() {
    const a = readArmed();
    fs.rmSync(ARMED, { force: true });
    console.log(a ? 'disarmed' : 'was not armed');
  },
  cancel() { cmds.off(); osAbort(); console.log('pending shutdown aborted'); },
  mode() {
    const a = process.argv[3];
    if (a !== 'sleep' && a !== 'shutdown') throw new Error('usage: night-owl mode <shutdown|sleep>');
    setAction(a);
    console.log(`when Claude finishes: ${a}`);
  },
  status() {
    const s = status();
    console.log(`armed:   ${s.armed ? `yes (pid ${s.pid})` : 'no'}`);
    console.log(`hooks:   ${s.hooks ? 'installed' : 'NOT installed (night-owl install)'}`);
    console.log(`mode:    ${s.action}`);
    console.log(`busy:    ${s.busy} session(s)${s.waiting ? `, ${s.waiting} waiting on background tasks` : ''}`);
    if (s.cpu != null) console.log(`load:    cpu ${s.cpu}%${s.gpu != null ? `, gpu ${s.gpu}%` : ''} (average)`);
    if (s.eta) console.log(`${s.action} in ${Math.max(0, Math.round((s.eta - s.now) / 1000))}s`);
  },
};
const c = cmds[process.argv[2] || (SEA ? 'ui' : '')]; // double-clicked exe = open the panel
if (!c) {
  console.log('usage: night-owl <ui|on|off|cancel|status|mode <shutdown|sleep>|install|uninstall>');
  process.exit(process.argv[2] ? 1 : 0);
}
try { await c(); } catch (e) { console.error(e.message); process.exit(1); }
