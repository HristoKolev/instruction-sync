import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { TEMP, exists, git, ok, pc, read, remote, skill } from './helpers.mjs';

const ITEM = 'skills/shared', FILE = 'skills/shared/SKILL.md';
const text = (first, last, source) => skill('shared', `${first}\n\nRead ~/.instruction-sync/sources/${source}/docs/x.md.\n\n1\n\n2\n\n3\n\n${last}`);
// `private` is installed and has a copy of what `team` holds. `team` is only there to compare.
function setupCopies() {
  const team = remote({ ...text('First.', 'Last.', 'team'), 'skills/shared/notes.md': 'Notes.\n', 'skills/shared/left-out.md': 'Team only.\n', ...skill('team-only', 'team'), 'rules/a.md': 'Team rule.\n' });
  const mine = remote({ ...text('First.', 'My own last.', 'private'), 'skills/shared/notes.md': 'Notes.\n', 'rules/a.md': 'Private rule.\n' });
  const box = pc([['team', team.url, '--no-install'], ['private', mine.url, '--push']]);
  ok(box.run()); ok(box.run('copies', 'add', ITEM, 'team', 'private')); ok(box.run());
  return { team, mine, box, change: (name, files) => ({ team, private: mine })[name].publish(files) };
}

test('a source with --no-install is downloaded, but not installed', () => {
  const { box } = setupCopies();
  assert.ok(exists(box.checkout('team', FILE))); assert.ok(!exists(box.at('.claude/skills/team-only')));
  assert.doesNotMatch(box.claude(), /Team rule|Team instructions|sources\/team/); assert.match(box.claude(), /Private rule/);
  assert.match(box.run('status').out, /pull only, not installed/);
});

test('says when a copy is behind, merges the change and keeps the differences', () => {
  const { team, box } = setupCopies(); assert.doesNotMatch(box.run().out, /REVIEW/);
  team.publish({ ...text('First, better.', 'Last.', 'team'), 'skills/shared/new.md': 'New.\n', 'skills/shared/left-out.md': 'Changed.\n' });
  assert.match(box.run().out, /REVIEW: skills\/shared changed in team, and private has a copy \(2 files\)\. Run: instruction-sync copies merge skills\/shared team private/);
  ok(box.run('copies', 'merge', ITEM, 'team', 'private'));
  assert.equal(read(box.checkout('private', FILE)), Object.values(text('First, better.', 'My own last.', 'private'))[0]);
  assert.equal(read(box.checkout('private', 'skills/shared/new.md')), 'New.\n'); assert.ok(!exists(box.checkout('private', 'skills/shared/left-out.md')));
  const synced = box.run(); ok(synced); assert.doesNotMatch(synced.out, /REVIEW/);
  ok(box.run('copies', 'done')); ok(box.run());

  // The next change of the same line is no conflict, because the copies were recorded as in line.
  team.publish(text('First, best.', 'Last.', 'team')); assert.match(box.run().out, /REVIEW/);
  ok(box.run('copies', 'merge', ITEM, 'team', 'private')); assert.match(read(box.checkout('private', FILE)), /First, best\.[^]*My own last\./);
});

test('merges back into a clone of a source that is only downloaded', () => {
  const { team, mine, box } = setupCopies(); mine.pull();
  mine.publish(text('First, from home.', 'My own last.', 'private'));
  assert.match(box.run().out, /REVIEW: skills\/shared changed in private, and team has a copy \(1 file\)/);
  const refused = box.run('copies', 'merge', ITEM, 'private', 'team'); assert.equal(refused.code, 2); assert.match(refused.out, /--into=/);
  const clone = path.join(TEMP, `clone-${path.basename(team.dir)}`); git(TEMP, 'clone', '-q', team.url, clone); // with CRLF
  assert.match(read(clone, FILE), /\r\n/);
  ok(box.run('copies', 'merge', ITEM, 'private', 'team', `--into=${clone}`));
  assert.equal(read(clone, FILE).replaceAll('\r\n', '\n'), Object.values(text('First, from home.', 'Last.', 'team'))[0]);
  assert.doesNotMatch(read(clone, FILE), /[^\r]\n/);
  git(clone, 'commit', '-qam', 'Merge the copy'); git(clone, 'push', '-q');
  const synced = box.run(); ok(synced); assert.doesNotMatch(synced.out, /REVIEW/);
});

test('a conflict writes nothing, and the difference can be kept', () => {
  const { team, mine, box } = setupCopies(); mine.pull();
  team.publish(text('Team version.', 'Last.', 'team')); mine.publish(text('My version.', 'My own last.', 'private')); ok(box.run());
  const before = read(box.checkout('private', FILE)), r = box.run('copies', 'merge', ITEM, 'team', 'private');
  assert.equal(r.code, 1); assert.match(r.out, /CONFLICT: skills\/shared\/SKILL\.md/); assert.equal(read(box.checkout('private', FILE)), before);
  assert.match(git(box.checkout('team'), ...r.out.match(/git -C ".+?" (.+)/)[1].split(' ')), /\+Team version\./);
  assert.match(box.run('copies', 'done').out, /Left open: skills\/shared/); assert.match(box.run().out, /REVIEW/);
  ok(box.run('copies', 'done', ITEM)); assert.doesNotMatch(box.run().out, /REVIEW/);
});

test('a file deleted in one place is deleted in the copy, unless it was changed there', () => {
  const { team, box } = setupCopies(); fs.rmSync(path.join(team.dir, 'skills/shared/notes.md')); team.publish({});
  ok(box.run()); ok(box.run('copies', 'merge', ITEM, 'team', 'private')); assert.ok(!exists(box.checkout('private', 'skills/shared/notes.md')));
  const other = setupCopies(); fs.writeFileSync(other.box.checkout('private', 'skills/shared/notes.md'), 'Mine.\n');
  fs.rmSync(path.join(other.team.dir, 'skills/shared/notes.md')); other.team.publish({}); ok(other.box.run());
  assert.equal(other.box.run('copies', 'merge', ITEM, 'team', 'private').code, 1); assert.equal(read(other.box.checkout('private', 'skills/shared/notes.md')), 'Mine.\n');
});

test('a PC without both sources stays quiet, and wrong input is rejected', () => {
  const { team, mine, box } = setupCopies(); team.publish(text('Changed.', 'Last.', 'team'));
  const alone = pc([['private', mine.url, '--push']]), r = alone.run(); ok(r); assert.doesNotMatch(r.out, /REVIEW/);
  assert.match(box.run('copies').out, /skills\/shared: team, private/);
  for (const args of [['add', '../x', 'team', 'private'], ['add', 'nowhere', 'team', 'private'], ['add', ITEM, 'team', 'nobody'], ['merge', 'nowhere', 'team', 'private'], ['merge', ITEM, 'team', 'nobody'], ['done', 'nowhere'], ['nope']]) assert.equal(box.run('copies', ...args).code, 2, args.join(' '));
});
