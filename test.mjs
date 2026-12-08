// Self-check: node test.mjs  (dry run, never shuts anything down)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'night-owl-'));
const env = {
  ...process.env, NIGHT_OWL_HOME: path.join(tmp, 'home'), NIGHT_OWL_SETTINGS: path.join(tmp, 'settings.json'),
  NIGHT_OWL_DRY: '1', NIGHT_OWL_GRACE_SEC: '2', NIGHT_OWL_COUNTDOWN_SEC: '2', NIGHT_OWL_POLL_SEC: '1',
  NIGHT_OWL_QUIET_MIN: '0.05', NIGHT_OWL_LOAD_FILE: path.join(tmp, 'load'), // quiet window 3 s, fake PC load
};
const pcLoad = (cpu, gpu = 0) => fs.writeFileSync(env.NIGHT_OWL_LOAD_FILE, `${cpu} ${gpu}`);
pcLoad(1);
const run = (args, input) => spawnSync(process.execPath, ['night-owl.mjs', ...args], { env, input, encoding: 'utf8' });
const event = (name, id = 's1') => run(['hook'], JSON.stringify({ hook_event_name: name, session_id: id }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = () => { try { return fs.readFileSync(path.join(env.NIGHT_OWL_HOME, 'night-owl.log'), 'utf8'); } catch { return ''; } };

// install keeps foreign settings, is idempotent, uninstall restores
fs.writeFileSync(env.NIGHT_OWL_SETTINGS, JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
run(['install']); run(['install']);
let s = JSON.parse(fs.readFileSync(env.NIGHT_OWL_SETTINGS, 'utf8'));
assert.equal(s.model, 'x');
assert.equal(s.hooks.Stop.length, 2);
assert.equal(s.hooks.UserPromptSubmit.length, 1);
run(['uninstall']);
s = JSON.parse(fs.readFileSync(env.NIGHT_OWL_SETTINGS, 'utf8'));
assert.deepEqual(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] });

// busy tracking
event('UserPromptSubmit', 'a'); event('PreToolUse', 'b');
assert.match(run(['status']).stdout, /busy:\s+2/);
event('Stop', 'a'); event('SessionEnd', 'b');
assert.match(run(['status']).stdout, /busy:\s+0/);

// watcher: no shutdown without activity, shutdown after all sessions idle
run(['on']);
await sleep(4000);
assert.ok(!log().includes('shutdown requested'), 'must not fire without seen activity');
event('UserPromptSubmit', 'a'); event('UserPromptSubmit', 'b');
await sleep(3000);
event('Stop', 'a');
await sleep(4000);
assert.ok(!log().includes('shutdown requested'), 'b still busy');
// b ends its turn while a background command still runs: not finished, must not shut down
const transcript = path.join(tmp, 'b.jsonl');
const line = (o) => fs.appendFileSync(transcript, JSON.stringify(o) + '\n');
line({ type: 'user', timestamp: '2000-01-01T00:00:00Z', toolUseResult: { backgroundTaskId: 'beforeboot' } }); // died with an earlier boot
line({ type: 'user', timestamp: new Date().toISOString(), toolUseResult: { stdout: '', backgroundTaskId: 'bgtask1' } });
const stopB = () => run(['hook'], JSON.stringify({ hook_event_name: 'Stop', session_id: 'b', transcript_path: transcript }));
pcLoad(90, 95); // the job is really running
stopB();
assert.match(run(['status']).stdout, /busy:\s+1 session\(s\), 1 waiting on background tasks/);
await sleep(6000);
assert.ok(!log().includes('shutdown requested'), 'b waits on a background task');
// the task reports back, Claude wakes, then really finishes
line({ type: 'queue-operation', content: '<task-notification>\n<task-id>bgtask1</task-id>\n<status>completed</status>\n</task-notification>' });
event('UserPromptSubmit', 'b');
stopB();
await sleep(5000);
assert.ok(log().includes('shutdown requested'), 'should fire after grace');
await sleep(7000);
assert.ok(log().includes('shutting down'));
run(['off']);

// sleep mode: same flow, sleeps instead of shutting down
run(['mode', 'sleep']);
run(['on']);
// ...and a leftover wait-loop that never reports back must not hold a quiet PC awake
pcLoad(90);
const zombie = path.join(tmp, 'a.jsonl');
fs.writeFileSync(zombie, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), toolUseResult: { backgroundTaskId: 'waitloop' } }) + '\n');
event('UserPromptSubmit', 'a');
run(['hook'], JSON.stringify({ hook_event_name: 'Stop', session_id: 'a', transcript_path: zombie }));
await sleep(7000);
assert.ok(!log().includes('sleep requested'), 'PC still working: keep waiting');
pcLoad(2); // whatever it was has ended; the wait-loop never says so
await sleep(13000);
assert.ok(log().includes('sleep requested'), 'quiet PC: leftover background task must not block sleep');
assert.equal(log().split('shutdown requested').length - 1, 1, 'sleep mode must not call shutdown');
run(['off']);
run(['mode', 'shutdown']);

// UI: serves page, rejects POST without token, arms with it
const PORT = 47470 + (process.pid % 100);
const u = spawn(process.execPath, ['night-owl.mjs', 'ui'], { env: { ...env, NIGHT_OWL_PORT: String(PORT), NIGHT_OWL_NO_OPEN: '1' }, stdio: 'ignore' });
await sleep(1500);
const base = `http://127.0.0.1:${PORT}`;
const token = (await (await fetch(base)).text()).match(/'x-night-owl': '([\w-]+)'/)[1];
assert.equal((await (await fetch(base + '/api/status')).json()).armed, false);
assert.equal((await fetch(base + '/api/on', { method: 'POST' })).status, 403);
const post = async (p) => (await fetch(base + p, { method: 'POST', headers: { 'x-night-owl': token } })).json();
const on = await post('/api/on');
assert.equal(on.armed, true);
assert.equal((await post('/api/off')).armed, false);
await sleep(2500); // watcher sees disarm and exits
assert.throws(() => process.kill(on.pid, 0), 'watcher must exit after off');
u.kill();
console.log('ok');
fs.rmSync(tmp, { recursive: true, force: true });
