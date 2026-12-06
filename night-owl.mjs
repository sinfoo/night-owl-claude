#!/usr/bin/env node
// night-owl-claude: shut the PC down once every Claude Code session has gone idle.
// Zero deps. Claude Code hooks (terminal, desktop app, IDE) write a per-session
// "busy" marker; a detached watcher shuts down when all markers are gone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = process.env.NIGHT_OWL_HOME || path.join(os.homedir(), '.night-owl');
const SESS = path.join(HOME, 'sessions');
const ARMED = path.join(HOME, 'armed.json');
const STATE = path.join(HOME, 'state.json'); // watcher progress, read by the UI
const LOG = path.join(HOME, 'night-owl.log');
const SETTINGS = process.env.NIGHT_OWL_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const SELF = fileURLToPath(import.meta.url);
const DRY = !!process.env.NIGHT_OWL_DRY;
const env = (k, d) => Number(process.env[k]) || d;
const GRACE = env('NIGHT_OWL_GRACE_SEC', 180) * 1000; // idle this long before countdown
const STALE = env('NIGHT_OWL_STALE_MIN', 60) * 60000; // ignore markers older than this (crashed sessions)
const COUNTDOWN = env('NIGHT_OWL_COUNTDOWN_SEC', 60); // OS shutdown timer, abortable
const POLL = env('NIGHT_OWL_POLL_SEC', 10) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => { try { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
const readArmed = () => { try { return JSON.parse(fs.readFileSync(ARMED, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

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
      if (e.hook_event_name === 'Stop' || e.hook_event_name === 'SessionEnd') fs.rmSync(f, { force: true });
      else fs.writeFileSync(f, String(Date.now())); // mtime = last activity
    } catch {}
  });
}

// ---- busy sessions = fresh markers ----
function busy() {
  let n = 0;
  let files = [];
  try { files = fs.readdirSync(SESS); } catch {}
  for (const f of files) {
    const p = path.join(SESS, f);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs < STALE) n++;
      else fs.rmSync(p, { force: true });
    } catch {}
  }
  return n;
}

// ---- OS shutdown ----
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

// ---- watcher (detached background process) ----
async function watch() {
  // arm() owns armed.json; the watcher never writes it, so a quick off cannot be undone by a late-starting watcher
  const armed = () => readArmed()?.pid === process.pid;
  let seen = false; // only shut down after we saw Claude work since arming
  let idleSince = null;
  const put = (shutdownAt = null) => { try { fs.writeFileSync(STATE, JSON.stringify({ seen, idleSince, shutdownAt })); } catch {} };
  log(`armed pid=${process.pid}`);
  while (armed()) {
    if (busy() > 0) { seen = true; idleSince = null; }
    else if (seen) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= GRACE) {
        osShutdown();
        log('countdown started');
        const end = Date.now() + COUNTDOWN * 1000;
        put(end);
        let aborted = false;
        while (Date.now() < end + 5000) {
          await sleep(Math.min(2000, POLL));
          if (!armed() || busy() > 0) { osAbort(); aborted = true; break; }
        }
        if (!aborted) { fs.rmSync(ARMED, { force: true }); log('shutting down'); return; }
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
const cmdLine = `node "${SELF.replace(/\\/g, '/')}" hook`;
const isOurs = (h) => /night-owl\.mjs" hook$/.test(h?.command || '');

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
  const p = spawn(process.execPath, [SELF, 'watch'], { detached: true, stdio: 'ignore', windowsHide: true });
  p.unref();
  fs.writeFileSync(ARMED, JSON.stringify({ pid: p.pid, since: Date.now() }));
  return `armed (watcher pid ${p.pid}). PC shuts down ${GRACE / 1000}s after all Claude sessions go idle.`;
}
function status() {
  const a = readArmed();
  const armed = !!(a && alive(a.pid));
  let st = {};
  if (armed) try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  const n = busy();
  const eta = !armed || n ? null : st.shutdownAt ?? (st.idleSince ? st.idleSince + GRACE + COUNTDOWN * 1000 : null);
  return { armed, pid: a?.pid, hooks: installed(), busy: n, counting: !!st.shutdownAt && !n, eta, now: Date.now(), dry: DRY };
}

// ---- local web UI: 127.0.0.1 only, POSTs need the per-run token baked into the page ----
function ui() {
  const port = env('NIGHT_OWL_PORT', 4747);
  const url = `http://127.0.0.1:${port}`;
  const token = randomUUID();
  const dir = path.dirname(SELF);
  const assets = { '/logo.png': 'image/png', '/favicon.png': 'image/png', '/banner.webp': 'image/webp' };
  const actions = { on: arm, off: () => fs.rmSync(ARMED, { force: true }), install };
  const open = () => {
    if (process.env.NIGHT_OWL_NO_OPEN) return;
    const [c, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    spawn(c, a, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  };
  const srv = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const json = (code, o) => send(code, 'application/json', JSON.stringify(o));
    try {
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) return json(403, { error: 'forbidden' }); // DNS rebinding
      const p = req.url.split('?')[0];
      if (req.method === 'GET' && p === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(path.join(dir, 'ui.html'), 'utf8').replace('__TOKEN__', token));
      if (req.method === 'GET' && Object.hasOwn(assets, p)) return send(200, assets[p], fs.readFileSync(path.join(dir, 'assets', p)));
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
  srv.listen(port, '127.0.0.1', () => { console.log(`Night Owl UI: ${url}  (Ctrl+C to close; the watcher keeps running)`); open(); });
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
  status() {
    const s = status();
    console.log(`armed:   ${s.armed ? `yes (pid ${s.pid})` : 'no'}`);
    console.log(`hooks:   ${s.hooks ? 'installed' : 'NOT installed (night-owl install)'}`);
    console.log(`busy:    ${s.busy} session(s)`);
    if (s.eta) console.log(`shutdown in ${Math.max(0, Math.round((s.eta - s.now) / 1000))}s`);
  },
};
const c = cmds[process.argv[2]];
if (!c) {
  console.log('usage: night-owl <ui|on|off|cancel|status|install|uninstall>');
  process.exit(process.argv[2] ? 1 : 0);
}
try { await c(); } catch (e) { console.error(e.message); process.exit(1); }
