// Build dist/night-owl.exe: Node single-executable with the panel and assets inside.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });
execFileSync(process.execPath, ['--build-sea', 'sea-config.json'], { stdio: 'inherit' }); // needs Node 25.5+
// Flip the PE subsystem from console (3) to GUI (2) so a double-click shows no console window.
const exe = 'dist/night-owl.exe';
const b = fs.readFileSync(exe);
b.writeUInt16LE(2, b.readUInt32LE(0x3c) + 92);
fs.writeFileSync(exe, b);
console.log('built ' + exe);
