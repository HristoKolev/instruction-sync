import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { exists, fails, git, ok, read, setup } from './helpers.mjs';

test('background runs notify once per problem, and not for a short outage', () => {
  const { team, box } = setup(); ok(box.run());
  const log = box.at('notified.txt'), file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  config.notify = [process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1], process.argv[2] + "\\n")', log]; fs.writeFileSync(file, JSON.stringify(config));
  fs.renameSync(team.url, `${team.url}-gone`); fails(box.run('sync', '--background'), /can't reach/); assert.ok(!exists(log));
  fs.renameSync(`${team.url}-gone`, team.url); git(box.checkout('team'), 'switch', '-qc', 'draft');
  fails(box.run('sync', '--background'), /draft/); fails(box.run('sync', '--background'), /draft/);
  assert.equal(read(log), 'instruction-sync: 1 problem. Run instruction-sync status\n');
});

test('a running sync blocks a second one, a dead one does not', () => {
  const { box } = setup(); const lock = box.at('.instruction-sync/lock');
  fs.writeFileSync(lock, String(process.pid)); assert.equal(box.run().code, 2);
  fs.writeFileSync(lock, '999999999'); ok(box.run()); assert.ok(!exists(lock));
});

test('bad input is rejected', () => {
  const { team, box } = setup();
  for (const args of [['add', 'team', 'other'], ['add', 'again', team.url], ['add', '../x', 'u'], ['add', 'x', '--upload-pack=x'], ['nope'], ['sync', '--push']]) assert.equal(box.run(...args).code, 2, args.join(' '));
  assert.equal(JSON.parse(read(box.at('.instruction-sync/config.json'))).sources.length, 2);
});
