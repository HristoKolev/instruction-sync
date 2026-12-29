import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { TEMP, exists, fails, git, ok, pc, setup, write } from './helpers.mjs';

test('an unreachable remote keeps the installed version', () => {
  const { team, box } = setup(); ok(box.run());
  const before = box.claude();
  fs.renameSync(team.url, `${team.url}-gone`);
  fails(box.run(), /team: can't reach the remote/);
  assert.equal(box.claude(), before); assert.ok(exists(box.at('.claude/skills/team-only/SKILL.md')));
});

test('a source that cannot be downloaded stops the whole install', () => {
  const { team } = setup();
  const box = pc([['team', team.url], ['private', path.join(TEMP, 'missing.git'), '--push']]);
  fails(box.run(), /Nothing was installed/);
  assert.ok(!exists(box.at('.codex/AGENTS.md'))); assert.deepEqual(fs.readdirSync(box.at('.instruction-sync/sources')), ['team']);
});

test('a first download survives a program that holds the new folder for a moment', () => {
  // On Windows a folder can't be renamed while a file in it is open, as when a virus scanner reads it. A hook of the clone
  // plays that program, because a real scanner can't be timed. The clone waits until the file is open.
  const { team } = setup(), box = pc([['team', team.url]]), dir = path.join(TEMP, 'template'), slash = p => p.replaceAll('\\', '/');
  write(dir, {
    'hold.mjs': "import fs from 'node:fs'; fs.openSync('.git/HEAD', 'r'); process.chdir('/'); fs.writeFileSync(process.argv[2], ''); setTimeout(() => {}, 1500);",
    'hooks/post-checkout': `#!/bin/sh\n"${slash(process.execPath)}" "${slash(dir)}/hold.mjs" "${slash(dir)}/held" >/dev/null 2>&1 &\nuntil [ -e "${slash(dir)}/held" ]; do sleep 0.1; done\n`,
  });
  fs.chmodSync(path.join(dir, 'hooks/post-checkout'), 0o755);
  git(TEMP, 'config', '--global', 'init.templateDir', dir);
  try { ok(box.run()); } finally { git(TEMP, 'config', '--global', '--unset', 'init.templateDir'); }
  assert.ok(exists(dir, 'held')); assert.match(box.claude(), /Team rule/);
  assert.deepEqual(fs.readdirSync(box.at('.instruction-sync/sources')), ['team']);
});

test('a new empty private repo works', () => {
  const url = path.join(TEMP, 'empty.git'); git(TEMP, 'init', '-q', '--bare', url);
  const box = pc([['private', url, '--push']]); ok(box.run()); ok(box.run());
  write(box.checkout('private'), { 'rules/a.md': 'First.\n' }); ok(box.run()); ok(box.run());
  assert.equal(git(url, 'rev-list', '--count', 'main'), '1');
});

test('a merge that fails, for example on signing, is undone', () => {
  const { mine, box } = setup(); ok(box.run());
  const checkout = box.checkout('private');
  write(checkout, { 'rules/b.md': 'Ours.\n' }); git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', 'Ours');
  git(checkout, 'config', 'commit.gpgsign', 'true'); git(checkout, 'config', 'gpg.program', 'no-such-program');
  mine.publish({ 'rules/c.md': 'Theirs.\n' });
  fails(box.run(), /private: can't merge/);
  assert.ok(!exists(checkout, '.git/MERGE_HEAD')); assert.equal(git(checkout, 'status', '--porcelain'), '');
  git(checkout, 'config', 'commit.gpgsign', 'false'); ok(box.run());
  assert.match(box.claude(), /Ours[\s\S]*Theirs/);
});

test('unsafe checkout states are reported and left alone', () => {
  const { box } = setup(); ok(box.run());
  git(box.checkout('team'), 'switch', '-qc', 'draft'); fails(box.run(), /is on draft, not main/);
  git(box.checkout('team'), 'switch', '-q', 'main'); ok(box.run());
  git(box.checkout('private'), 'remote', 'set-url', 'origin', box.checkout('team')); fails(box.run(), /was cloned from/);
});
