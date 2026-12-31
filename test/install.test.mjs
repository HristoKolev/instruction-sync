import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TEMP, exists, fails, git, notifications, ok, pc, read, setup, write } from './helpers.mjs';

test('installs both sources into both clients, private last and winning', () => {
  const { box } = setup();
  ok(box.run());
  for (const text of [box.claude(), box.codex()]) {
    assert.match(text, /^Team instructions: installed$/m);
    assert.ok(text.indexOf('Team rule.') > 0 && text.indexOf('Team rule.') < text.indexOf('Private rule.'));
    assert.ok(!text.includes('\r'));
  }
  for (const dir of ['.claude/skills', '.agents/skills']) {
    assert.match(read(box.at(dir), 'shared/SKILL.md'), /private/);
    assert.match(read(box.at(dir), 'team-only/SKILL.md'), /team/);
  }
  const second = box.run(); ok(second); assert.match(second.out, /Up to date/);
});

test("the user's own files, skills and links are left alone, also by uninstall", () => {
  const { box } = setup();
  const elsewhere = path.join(TEMP, 'elsewhere'); write(elsewhere, { 'SKILL.md': 'mine' });
  write(box.home, { '.codex/AGENTS.md': '# My own notes\r\n\r\nKeep me.\r\n', '.claude/CLAUDE.md': 'Mine.', '.claude/settings.json': '{"hooks":{}}', '.claude/skills/shared/SKILL.md': 'hand-made', '.claude/skills/synced/x.txt': 'x' });
  fs.symlinkSync(elsewhere, box.at('.claude/skills/linked'), 'junction');
  fails(box.run(), /skills\/shared already exists/);
  assert.match(box.codex(), /Private rule[\s\S]*# My own notes\n\nKeep me\.\n$/);
  ok(box.run('uninstall'));
  assert.equal(box.codex(), '# My own notes\n\nKeep me.\n');
  assert.ok(!exists(box.at('.claude/rules/instruction-sync.md')));
  assert.deepEqual(fs.readdirSync(box.at('.claude/skills')).sort(), ['linked', 'shared', 'synced']);
  assert.deepEqual(fs.readdirSync(box.at('.agents/skills')), []);
  assert.equal(read(box.at('.claude/skills/shared/SKILL.md')), 'hand-made'); assert.equal(read(elsewhere, 'SKILL.md'), 'mine');
  assert.equal(read(box.at('.claude/CLAUDE.md')), 'Mine.'); assert.equal(read(box.at('.claude/settings.json')), '{"hooks":{}}');
  assert.ok(exists(box.checkout('private', 'skills/shared/SKILL.md')));
});

test('an edited rules block is not overwritten', () => {
  const { team, box } = setup(); ok(box.run());
  const edited = box.codex().replace('Private rule.', 'Edited by an agent.'); fs.writeFileSync(box.at('.codex/AGENTS.md'), edited);
  team.publish({ 'rules/a.md': 'New team rule.\n' });
  fails(box.run(), /AGENTS.md: the installed block was edited/);
  assert.equal(box.codex(), edited); assert.match(box.claude(), /New team rule/);
});

test('a source removed from the config is uninstalled, its checkout stays', () => {
  const { box } = setup(); ok(box.run());
  const file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  config.sources.shift(); fs.writeFileSync(file, JSON.stringify(config));
  ok(box.run());
  assert.doesNotMatch(box.claude(), /Team instructions: installed/); assert.ok(!exists(box.at('.claude/skills/team-only'))); assert.ok(exists(box.checkout('team')));
});

test('a machine leaves out the skills and rule files that its config names', () => {
  const { mine, box } = setup(); mine.publish({ 'rules/drafts.md': 'Drafts rule.\n' }); ok(box.run());
  assert.match(box.claude(), /Drafts rule/);
  const file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  const leave = names => { config.leaveOut = names; fs.writeFileSync(file, JSON.stringify(config)); };
  leave(['shared', 'drafts.md', 'nowhere']);
  const r = box.run(); ok(r); assert.match(r.out, /names nowhere, which no source has/);
  for (const text of [box.claude(), box.codex()]) { assert.doesNotMatch(text, /Drafts rule/); assert.match(text, /Private rule/); }
  for (const dir of ['.claude/skills', '.agents/skills']) assert.deepEqual(fs.readdirSync(box.at(dir)), ['team-only']);
  assert.ok(exists(box.checkout('private', 'skills/shared/SKILL.md')));
  leave([]); ok(box.run()); assert.match(read(box.at('.claude/skills'), 'shared/SKILL.md'), /private/);
});

test('a source whose rules are all left out does not count as installed, its skills still are', () => {
  const { box } = setup(); const file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  box.run(); fs.renameSync(box.checkout('team', 'rules/a.md'), box.checkout('team', 'rules/team.md')); config.leaveOut = ['team.md']; fs.writeFileSync(file, JSON.stringify(config));
  ok(box.run());
  for (const text of [box.claude(), box.codex()]) { assert.doesNotMatch(text, /Team instructions: installed|Team rule/); assert.match(text, /Private instructions: installed/); }
  assert.ok(exists(box.at('.claude/skills/team-only')));
});

test('a rule file that names hosts reaches only those machines, without its front matter', () => {
  const host = os.hostname(), { mine, box } = setup();
  const hosts = v => `---\nhosts: ${v}\n---\n\n`;
  mine.publish({
    'rules/b.md': `${hosts(host.toUpperCase())}Rule by name.\n`, 'rules/c.md': `${hosts(`nowhere, ${host.slice(0, 3)}*`)}Rule by pattern.\n`,
    'rules/d.md': `${hosts('nowhere')}Rule for others.\n`, 'rules/e.md': `${hosts(`${host}x, x${host}`)}Rule for longer names.\n`,
  });
  ok(box.run());
  for (const text of [box.claude(), box.codex()]) {
    assert.match(text, /Private rule\.\n\nRule by name\.\n\nRule by pattern\./); assert.doesNotMatch(text, /for others|for longer names/);
  }
  mine.publish({ 'rules/d.md': `${hosts('')}Rule for nobody.\n` });
  fails(box.run(), /private\/rules\/d\.md names no host/); assert.doesNotMatch(box.claude(), /for nobody/); assert.match(box.claude(), /Rule by name/);
});

test('a rule file with front matter but no valid hosts line reaches no machine, and is reported', () => {
  const { mine, box } = setup(), host = os.hostname();
  const bad = { misspelled: `---\nhost: ${host}\n---`, capital: `---\nHosts: ${host}\n---`, other: '---\npaths: x\n---\n\nhosts: nowhere', empty: '---\n---', unclosed: `---\nhosts: ${host}`, space: `--- \nhosts: ${host}\n---` };
  mine.publish({ ...Object.fromEntries(Object.entries(bad).map(([n, t]) => [`rules/${n}.md`, `${t}\n\nRule of ${n}.\n`])), 'rules/line.md': 'Rule above a line.\n\n---\n\nRule below it.\n' });
  const r = box.run(); fails(r, /front matter/);
  for (const n of Object.keys(bad)) { assert.match(r.out, new RegExp(`private/rules/${n}\\.md has front matter without a valid "hosts:" line, so no machine gets it`)); assert.ok(!box.claude().includes(`Rule of ${n}`), n); }
  assert.match(box.claude(), /Private rule\.\n\nRule above a line\.\n\n---\n\nRule below it\./);
});

test('a rule file that cannot be read is left out, and everything else is installed', () => {
  const { team, mine, box } = setup(), notified = notifications(box); ok(box.run());
  mine.publish({ 'rules/a.md': 'New private rule.\n', 'rules/b.md/x.txt': 'A folder with the name of a rule file.\n' }); team.publish({ 'rules/a.md': 'New team rule.\n' });
  fails(box.run('sync', '--background'), /private\/rules\/b\.md can't be read, so it was left out/);
  for (const text of [box.claude(), box.codex()]) assert.match(text, /New team rule\.[^]*New private rule\./);
  assert.equal(notified().length, 1); fails(box.run('status'), /b\.md can't be read/);
});

test('only installed clients are touched', () => {
  const { team } = setup(); const box = pc([['team', team.url]], { clients: ['.claude'] }); ok(box.run());
  assert.ok(!exists(box.at('.codex'))); assert.ok(!exists(box.at('.agents')));
});

test('says so when it finds neither client, instead of calling that up to date', () => {
  const { team } = setup(), box = pc([['team', team.url]], { clients: [] });
  const first = box.run(); fails(first, /Nothing was installed, because neither Claude Code nor Codex was found/); assert.doesNotMatch(first.out, /Up to date/);
  fails(box.run('status'), /neither Claude Code nor Codex was found/);
  fs.mkdirSync(box.at('.claude')); ok(box.run()); assert.match(box.claude(), /Team rule/);
  ok(pc([['team', team.url, '--no-install']], { clients: [] }).run());
});

test('shell scripts keep their line endings', () => {
  const { mine, box } = setup(); git(mine.dir, 'config', 'core.autocrlf', 'false'); mine.publish({ 'skills/shared/run.sh': 'echo 1\necho 2\n' });
  ok(box.run()); assert.equal(read(box.at('.claude/skills/shared/run.sh')), 'echo 1\necho 2\n');
});
