// Build dist/night-owl.exe: Node single-executable with the panel and assets inside.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const exe = 'dist/night-owl.exe';
const tmp = 'dist/night-owl.build.exe';
const old = 'dist/night-owl.old.exe';
// A fresh 100 MB exe is locked for a few seconds while antivirus scans it: retry instead of failing the build.
const retry = (fn) => {
  for (let k = 0; ; k++) {
    try { return fn(); }
    catch (e) { if (!['EBUSY', 'EPERM'].includes(e.code) || k > 60) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); }
  }
};
fs.mkdirSync('dist', { recursive: true });
// Build beside the real exe, then swap. Live Claude sessions run dist/night-owl.exe as their hook, so it is
// often locked: Windows refuses to overwrite a running exe but lets us rename it out of the way.
fs.writeFileSync('dist/sea-config.json', JSON.stringify({ ...JSON.parse(fs.readFileSync('sea-config.json', 'utf8')), output: tmp }));
execFileSync(process.execPath, ['--build-sea', 'dist/sea-config.json'], { stdio: 'inherit' }); // needs Node 25.5+
// Flip the PE subsystem from console (3) to GUI (2) so a double-click shows no console window.
const b = fs.readFileSync(tmp);
b.writeUInt16LE(2, b.readUInt32LE(0x3c) + 92);
retry(() => fs.writeFileSync(tmp, b));
try { fs.rmSync(old, { force: true }); } catch {} // still running from an earlier build: leave it
if (fs.existsSync(exe)) retry(() => fs.renameSync(exe, fs.existsSync(old) ? `dist/night-owl.${Date.now()}.old.exe` : old));
retry(() => fs.renameSync(tmp, exe));
console.log('built ' + exe);
