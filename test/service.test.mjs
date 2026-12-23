import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { taskScript } from '../sync.mjs';
import { TEMP } from './helpers.mjs';

const ps = s => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', s], { encoding: 'utf8', windowsHide: true });

// Registers the real task without a schedule, runs it once and removes it. A stand-in script
// takes the place of the sync, so the real home folder is never touched.
test('the Windows task starts the script with the background flag', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const name = `instruction-sync-test-${process.pid}`, stand = path.join(TEMP, 'stand in.mjs'), log = path.join(TEMP, 'task.txt');
  fs.writeFileSync(stand, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + ' in ' + process.cwd());`);
  const real = fileURLToPath(new URL('../sync.mjs', import.meta.url)), script = taskScript(30, { name, trigger: false });
  assert.ok(script.includes(real));
  assert.ok(script.includes(`"${process.execPath}"`), 'uses the Node path as started, so a version manager can switch versions behind it');
  try {
    ps(`${script.replace(real, stand)}\nStart-ScheduledTask -TaskName '${name}'`);
    for (let i = 0; i < 50 && !fs.existsSync(log); i++) await new Promise(r => setTimeout(r, 200));
    assert.equal(fs.readFileSync(log, 'utf8'), `sync --background in ${path.dirname(real)}`);
  } finally { ps(`Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false`); }
});
