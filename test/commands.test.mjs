import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { exists, fails, git, notifications, ok, read, setup } from './helpers.mjs';

test('background runs notify once per problem, and not for a short outage', () => {
  const { team, box } = setup(); ok(box.run());
  const notified = notifications(box);
  fs.renameSync(team.url, `${team.url}-gone`); fails(box.run('sync', '--background'), /can't reach/); assert.deepEqual(notified(), []);
  fs.renameSync(`${team.url}-gone`, team.url); git(box.checkout('team'), 'switch', '-qc', 'draft');
  fails(box.run('sync', '--background'), /draft/); fails(box.run('sync', '--background'), /draft/);
  assert.deepEqual(notified(), ['instruction-sync: 1 problem. Run instruction-sync status']);
});

test('a problem that a run by hand met first is still notified by the background run', () => {
  const { box } = setup(), notified = notifications(box); ok(box.run());
  git(box.checkout('team'), 'switch', '-qc', 'draft'); fails(box.run(), /draft/); assert.deepEqual(notified(), []);
  fails(box.run('sync', '--background'), /draft/); assert.equal(notified().length, 1);
  fails(box.run(), /draft/); fails(box.run('sync', '--background'), /draft/); assert.equal(notified().length, 1);
});

test('a background run records and notifies what stops it, once', () => {
  const { box } = setup(), notified = notifications(box); ok(box.run('sync', '--background'));
  const file = box.at('.instruction-sync/config.json'), good = read(file), last = () => JSON.parse(read(box.at('.instruction-sync/last-run.json'))), rules = box.claude(), { reached } = last();
  for (const [broken, count] of [[good.replace('{', '{,'), 1], ['{ "sources": 1 }', 2], ['null', 2], ['{ "sources": [null] }', 3]]) { // `null` gives the same message as the one before it
    fs.writeFileSync(file, broken);
    for (const again of [1, 2]) { const r = box.run('sync', '--background'); assert.notEqual(r.code, 0, `${broken} ${again}`); assert.equal(last().problems.length, 1); assert.equal(notified().length, count, broken); }
  }
  fs.writeFileSync(file, '{'); const { problems } = last(); assert.equal(box.run().code, 2); assert.deepEqual(last().problems, problems, 'a run by hand only prints it');
  box.run('sync', '--background'); assert.match(last().problems[0], /Can't read ~\/\.instruction-sync\/config\.json/); assert.deepEqual(last().reached, reached); assert.equal(box.claude(), rules);
  fs.writeFileSync(file, good); ok(box.run('sync', '--background')); assert.deepEqual(last().problems, []); ok(box.run('status'));
});

test('a background run that finds another one is no problem, and a damaged record repairs itself', () => {
  const { box } = setup(), notified = notifications(box), record = box.at('.instruction-sync/last-run.json'); ok(box.run('sync', '--background'));
  const before = read(record), lock = box.at('.instruction-sync/lock'); fs.writeFileSync(lock, String(process.pid));
  assert.equal(box.run('sync', '--background').code, 2); assert.equal(read(record), before); assert.deepEqual(notified(), []); fs.rmSync(lock);
  fs.writeFileSync(record, '{'); assert.equal(box.run('sync', '--background').code, 2); assert.equal(notified().length, 1); ok(box.run('sync', '--background'));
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
