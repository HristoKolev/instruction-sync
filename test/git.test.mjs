import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { clone, exists, fails, git, ok, pc, read, setup, skill } from './helpers.mjs';

test('team updates arrive: changed rule, new skill, removed skill, removed override', () => {
  const { team, mine, box } = setup(); ok(box.run());
  fs.rmSync(path.join(team.dir, 'skills/team-only'), { recursive: true });
  team.publish({ 'rules/a.md': 'New team rule.\n', ...skill('added', 'team') });
  fs.rmSync(path.join(mine.dir, 'skills/shared'), { recursive: true }); mine.publish({});
  ok(box.run());
  assert.match(box.codex(), /New team rule/);
  assert.ok(exists(box.at('.claude/skills/added'))); assert.ok(!exists(box.at('.claude/skills/team-only')));
  assert.match(read(box.at('.agents/skills/shared/SKILL.md')), /team/);
});

test('an edit through a skill link reaches the other PC, and never the team repo', () => {
  const { team, mine, box } = setup(); ok(box.run());
  const other = pc([['team', team.url], ['private', mine.url, '--push']]); ok(other.run());
  fs.writeFileSync(box.at('.claude/skills/shared/LEARNINGS.md'), 'Lesson.\n');
  fs.writeFileSync(box.at('.claude/skills/team-only/LEARNINGS.md'), 'Team lesson.\n');
  const r = box.run(); ok(r); assert.match(r.out, /private: pushed your changes/); assert.doesNotMatch(r.out, /Up to date/); assert.match(r.out, /team: 1 changed file .* not yet in a pull request/);
  ok(other.run());
  assert.equal(read(other.at('.agents/skills/shared/LEARNINGS.md')), 'Lesson.\n');
  assert.ok(!exists(other.at('.agents/skills/team-only/LEARNINGS.md')));
  assert.equal(git(team.url, 'rev-list', '--count', 'main'), '1');
  assert.ok(!git(team.url, 'ls-tree', '-r', '--name-only', 'main').includes('LEARNINGS'));
});

test('changes from two PCs merge when they do not overlap', () => {
  const { mine, box } = setup(); ok(box.run());
  mine.publish({ 'rules/b.md': 'From the other PC.\n' });
  fs.writeFileSync(box.checkout('private', 'rules/c.md'), 'From this PC.\n');
  ok(box.run());
  assert.match(box.claude(), /From the other PC[\s\S]*From this PC/);
  mine.pull(); assert.ok(exists(mine.dir, 'rules/c.md'));
});

test('a conflict leaves this PC as it was, without conflict markers, and is reported', () => {
  const { team, mine, box } = setup(); ok(box.run());
  mine.publish({ 'rules/a.md': 'Theirs.\n' });
  fs.writeFileSync(box.checkout('private', 'rules/a.md'), 'Ours.\n');
  team.publish({ 'rules/a.md': 'New team rule.\n' });
  fails(box.run(), /private: changes on this PC conflict/);
  assert.equal(read(box.checkout('private'), 'rules/a.md'), 'Ours.\n');
  assert.match(box.codex(), /New team rule[\s\S]*Ours/); assert.ok(!exists(box.checkout('private'), '.git/MERGE_HEAD'));
  fails(box.run('status'), /conflict/);
});

test('a team update that touches a locally edited file is reported and changes nothing', () => {
  const { team, box } = setup(); ok(box.run());
  fs.writeFileSync(box.checkout('team', 'rules/a.md'), 'Local edit.\n');
  team.publish({ 'rules/a.md': 'New team rule.\n' });
  fails(box.run(), /team: can't update/);
  assert.equal(read(box.checkout('team'), 'rules/a.md'), 'Local edit.\n');
});

// Both PCs changed the same line. Returns the message of the sync that found it.
function conflict({ mine, box }) {
  mine.publish({ 'rules/a.md': 'Theirs.\n', 'rules/new.md': 'New from the other PC.\n' });
  fs.writeFileSync(box.checkout('private', 'rules/a.md'), 'Ours.\n');
  return box.run();
}

test('the message about a conflict leads to a merge outside the folder that the agents read', () => {
  const { mine, box } = setup(); ok(box.run());
  const r = conflict({ mine, box }), dir = clone(mine.url); fails(r, /in a clone of your own/);
  assert.ok(r.out.includes(`git clone ${mine.url} <folder>`), r.out);
  const [, from] = /git -C <folder> pull --no-rebase "(.+?)" HEAD/.exec(r.out);
  assert.throws(() => git(dir, 'pull', '--no-rebase', from, 'HEAD')); assert.match(read(dir, 'rules/a.md'), /<<<<<<<[^]*Ours\./);
  fs.writeFileSync(path.join(dir, 'rules/a.md'), 'Both.\n'); git(dir, 'commit', '-qam', 'Merge'); git(dir, 'push', '-q');
  ok(box.run()); assert.match(box.claude(), /Both\.\n\nNew from the other PC/); assert.equal(git(box.checkout('private'), 'status', '--porcelain'), '');
});

for (const kind of ['merge', 'rebase']) test(`an unfinished ${kind} keeps the installed rules of that source, and the others are updated`, () => {
  const { team, mine, box } = setup(); ok(box.run()); conflict({ mine, box });
  const dir = box.checkout('private'); assert.throws(() => git(dir, kind, 'origin/main')); assert.match(read(dir, 'rules/a.md'), /<<<<<<</);
  team.publish({ 'rules/a.md': 'New team rule.\n' });
  for (const args of [['sync', '--background'], ['sync']]) {
    const r = box.run(...args); fails(r, /private: a merge or rebase is unfinished in .*its rules stay as installed.*clone of your own/);
    for (const text of [box.claude(), box.codex()]) { assert.match(text, /New team rule\.[^]*Private instructions: installed\n\nOurs\./); assert.doesNotMatch(text, /<<<<<<<|Theirs|New from the other PC/); }
  }
  fs.writeFileSync(path.join(dir, 'rules/a.md'), 'Both.\n'); git(dir, 'add', '-A'); git(dir, '-c', 'core.editor=true', kind, '--continue');
  ok(box.run()); assert.match(box.claude(), /Both\.\n\nNew from the other PC/);
});

test('conflict markers of a stash are neither installed nor published', () => {
  const { mine, box } = setup(); ok(box.run());
  const dir = box.checkout('private'); fs.writeFileSync(path.join(dir, 'rules/a.md'), 'Ours.\n'); git(dir, 'stash', '-q');
  mine.publish({ 'rules/a.md': 'Theirs.\n' }); ok(box.run()); assert.throws(() => git(dir, 'stash', 'pop')); assert.match(read(dir, 'rules/a.md'), /<<<<<<</);
  fails(box.run(), /private: a merge or rebase is unfinished/);
  assert.match(box.claude(), /Theirs\./); assert.doesNotMatch(box.claude(), /<<<<<<</); assert.equal(git(mine.url, 'show', 'main:rules/a.md'), 'Theirs.');
});

test('a checkout on another branch keeps the installed rules', () => {
  const { mine, box } = setup(); ok(box.run()); const dir = box.checkout('team');
  git(dir, 'switch', '-qc', 'draft'); fs.writeFileSync(path.join(dir, 'rules/a.md'), 'Draft.\n'); fs.rmSync(path.join(dir, 'skills/team-only'), { recursive: true }); mine.publish({ 'rules/a.md': 'New private rule.\n' });
  fails(box.run(), /team: .* is on draft, not main, so it was not updated and its rules stay as installed/);
  assert.match(box.claude(), /Team rule\.[^]*New private rule\./); assert.doesNotMatch(box.claude(), /Draft/);
  assert.ok(!exists(box.at('.claude/skills/team-only')), 'skills follow the folder, as the README says');
  git(dir, 'commit', '-qam', 'Draft'); git(dir, 'switch', '-q', 'main'); ok(box.run()); assert.match(box.claude(), /Team rule\./); assert.ok(exists(box.at('.claude/skills/team-only')));
});

test('without a record of the last good rules, as after an update of the tool, all installed rules stay', () => {
  const { team, box } = setup(); ok(box.run());
  const file = box.at('.instruction-sync/last-run.json'), last = JSON.parse(read(file)), before = box.claude(); delete last.rules; fs.writeFileSync(file, JSON.stringify(last));
  git(box.checkout('private'), 'switch', '-qc', 'draft'); team.publish({ 'rules/a.md': 'New team rule.\n', ...skill('added', 'team') });
  fails(box.run(), /No rules were changed, because .* private/); assert.equal(box.claude(), before); assert.ok(exists(box.at('.claude/skills/added')));
  git(box.checkout('private'), 'switch', '-q', 'main'); ok(box.run()); assert.match(box.claude(), /New team rule/);
});
