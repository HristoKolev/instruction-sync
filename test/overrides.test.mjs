import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fails, git, ok, pc, read, setup } from './helpers.mjs';

const RULES = (commits, tests) => `# Rules\n\n## Commits, always!\n\n${commits}\n\n\`\`\`sh\n# not a heading\n\`\`\`\n\n### Detail\n\nMore.\n\n## Tests\n\n${tests}\n`;
const TARGET = 'team/docs/rules.md#commits-always';
const entries = box => JSON.parse(read(box.checkout('private'), 'overrides.json'));

test('says when an overridden section changed, until somebody has reviewed it', () => {
  const { team, box } = setup(); team.publish({ 'docs/rules.md': RULES('Ask first.', 'Run them.') }); ok(box.run());
  ok(box.run('reviewed', TARGET)); assert.deepEqual(Object.keys(entries(box)), [TARGET]);
  assert.doesNotMatch(box.run().out, /REVIEW/);

  team.publish({ 'docs/rules.md': RULES('Ask first.', 'Run them twice.') });
  assert.doesNotMatch(box.run().out, /REVIEW/);

  team.publish({ 'docs/rules.md': RULES('Never ask.', 'Run them twice.') });
  const changed = box.run(); ok(changed);
  assert.match(changed.out, /REVIEW: team\/docs\/rules\.md#commits-always changed, and private overrides it/);
  const [, dir, args] = /git -C "(.+?)" (diff .+?)\. Then/.exec(changed.out);
  assert.match(git(dir.replace('~', box.home), ...args.split(' ')), /-Ask first\.\n\+Never ask\./);
  assert.match(box.run('status').out, /REVIEW/);

  ok(box.run('reviewed')); assert.doesNotMatch(box.run().out, /REVIEW/); assert.doesNotMatch(box.run('status').out, /REVIEW/);
});

test('a review on one PC counts on the others', () => {
  const { team, mine, box } = setup(); const other = pc([['team', team.url], ['private', mine.url, '--push']]);
  ok(box.run()); ok(box.run('reviewed', 'team/rules/a.md')); ok(box.run()); ok(other.run());
  team.publish({ 'rules/a.md': 'Changed.\n' });
  assert.match(box.run().out, /REVIEW: team\/rules\/a\.md/); assert.match(other.run().out, /REVIEW: team\/rules\/a\.md/);
  ok(other.run('reviewed', 'team/rules/a.md')); ok(other.run());
  assert.doesNotMatch(box.run().out, /REVIEW/);
});

test('a review of a version that this PC does not have yet is no change', () => {
  const { team, mine, box } = setup(); const other = pc([['team', team.url], ['private', mine.url, '--push']]);
  ok(box.run()); team.publish({ 'rules/a.md': 'Changed.\n' });
  ok(other.run()); ok(other.run('reviewed', 'team/rules/a.md')); ok(other.run());
  fs.renameSync(team.url, `${team.url}-gone`); fails(box.run(), /can't reach/); assert.doesNotMatch(box.run().out, /REVIEW/);
  fs.renameSync(`${team.url}-gone`, team.url); const r = box.run(); ok(r); assert.doesNotMatch(r.out, /REVIEW/);
});

test('covers a replaced skill, and hints at one that is not recorded', () => {
  const { team, box } = setup();
  assert.match(box.run().out, /skill shared: private replaces team\. To hear when that one changes, run: instruction-sync reviewed team\/skills\/shared/);
  ok(box.run('reviewed', 'team/skills/shared')); assert.doesNotMatch(box.run().out, /To hear/);
  team.publish({ 'skills/shared/extra.md': 'New file.\n' });
  assert.match(box.run().out, /REVIEW: team\/skills\/shared changed/);
});

test('a section that is gone is reported, and a review forgets it', () => {
  const { team, box } = setup(); team.publish({ 'docs/rules.md': RULES('a', 'b') }); ok(box.run()); ok(box.run('reviewed', TARGET));
  team.publish({ 'docs/rules.md': '# Rules\n' });
  assert.match(box.run().out, /REVIEW: team\/docs\/rules\.md#commits-always is gone/);
  ok(box.run('reviewed', TARGET)); assert.deepEqual(entries(box), {}); assert.doesNotMatch(box.run().out, /REVIEW/);
});

test('a background run notifies once about a change', () => {
  const { team, box } = setup(); ok(box.run()); ok(box.run('reviewed', 'team/rules/a.md'));
  const log = box.at('notified.txt'), file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  config.notify = [process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1], process.argv[2] + "\\n")', log]; fs.writeFileSync(file, JSON.stringify(config));
  team.publish({ 'rules/a.md': 'Changed.\n' });
  ok(box.run('sync', '--background')); ok(box.run('sync', '--background'));
  assert.equal(read(log), 'instruction-sync: 1 change to review. Run instruction-sync status\n');
});

test('a wrong target is rejected, and a PC without that source stays quiet', () => {
  const { team, mine, box } = setup(); ok(box.run());
  for (const target of ['team/nowhere.md', 'team/rules/a.md#nowhere', 'nobody/rules/a.md', 'team', 'team/../private/rules/a.md']) assert.equal(box.run('reviewed', target).code, 2, target);
  assert.equal(pc([['team', team.url]]).run('reviewed', 'team/rules/a.md').code, 2);
  ok(box.run('reviewed', 'team/rules/a.md')); ok(box.run()); team.publish({ 'rules/a.md': 'Changed.\n' });
  const alone = pc([['private', mine.url, '--push']]), r = alone.run(); ok(r); assert.doesNotMatch(r.out, /REVIEW/);
  ok(alone.run('reviewed')); assert.deepEqual(Object.keys(entries(alone)), ['team/rules/a.md']);
});
