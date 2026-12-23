import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { exists, fails, git, ok, pc, read, setup, skill } from './helpers.mjs';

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
