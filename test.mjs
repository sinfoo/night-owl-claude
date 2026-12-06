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
};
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
const w = spawn(process.execPath, ['night-owl.mjs', 'watch'], { env, stdio: 'ignore' });
await sleep(4000);
assert.ok(!log().includes('shutdown requested'), 'must not fire without seen activity');
event('UserPromptSubmit', 'a'); event('UserPromptSubmit', 'b');
await sleep(3000);
event('Stop', 'a');
await sleep(4000);
assert.ok(!log().includes('shutdown requested'), 'b still busy');
event('Stop', 'b');
await sleep(5000);
assert.ok(log().includes('shutdown requested'), 'should fire after grace');
await sleep(7000);
assert.ok(log().includes('shutting down'));
w.kill();
console.log('ok');
fs.rmSync(tmp, { recursive: true, force: true });
