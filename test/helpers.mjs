// Runs the real command against real Git repos and a throwaway home folder.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const SYNC = fileURLToPath(new URL('../sync.mjs', import.meta.url));
export const TEMP = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'instruction-sync-'));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|CODEX|GIT_)/i.test(k)));
const gitEnv = { ...cleanEnv(), GIT_CONFIG_GLOBAL: path.join(TEMP, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '[user]\nname = Test\nemail = t@example.invalid\n[init]\ndefaultBranch = main\n[core]\nautocrlf = true\n');
export const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: gitEnv, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
export const write = (dir, files) => { for (const [p, t] of Object.entries(files)) { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); } };
export const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
export const exists = (...p) => fs.lstatSync(path.join(...p), { throwIfNoEntry: false }) !== undefined;
export const skill = (name, text) => ({ [`skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: Test.\n---\n\n${text}\n` });

let n = 0;
// A remote, plus a working copy that stands for a colleague or another PC.
export function remote(files) {
  const dir = path.join(TEMP, `remote-${++n}`), bare = `${dir}.git`;
  fs.mkdirSync(dir); git(dir, 'init', '-q'); git(TEMP, 'init', '-q', '--bare', bare);
  git(dir, 'remote', 'add', 'origin', bare);
  const publish = f => { write(dir, f); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'Change'); git(dir, 'push', '-q', '-u', 'origin', 'main'); };
  publish(files);
  return { dir, url: bare, publish, pull: () => git(dir, 'pull', '-q') };
}
// A clone that somebody makes to work on a source outside the folder that the agents read.
export const clone = url => { const dir = path.join(TEMP, `clone-${++n}`); git(TEMP, 'clone', '-q', url, dir); return dir; };
export function pc(sources, { clients = ['.claude', '.codex'] } = {}) {
  const home = path.join(TEMP, `home-${++n}`);
  for (const c of clients) fs.mkdirSync(path.join(home, c), { recursive: true });
  const run = (...args) => { const r = spawnSync(process.execPath, [SYNC, ...args], { env: { ...gitEnv, USERPROFILE: home, HOME: home }, encoding: 'utf8', windowsHide: true }); return { code: r.status, out: r.stdout + r.stderr }; };
  for (const [name, url, ...flags] of sources) assert.equal(run('add', name, url, ...flags).code, 0);
  const at = (...p) => path.join(home, ...p);
  return { home, at, run, checkout: (name, ...p) => at('.instruction-sync/sources', name, ...p), claude: () => read(home, '.claude/rules/instruction-sync.md'), codex: () => read(home, '.codex/AGENTS.md') };
}
// Lets the box write its notifications to a file, and returns a function that reads them.
export function notifications(box) {
  const log = box.at('notified.txt'), file = box.at('.instruction-sync/config.json'), config = JSON.parse(read(file));
  config.notify = [process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1], process.argv[2] + "\\n")', log]; fs.writeFileSync(file, JSON.stringify(config));
  return () => exists(log) ? read(log).trim().split('\n') : [];
}
export const ok = r => assert.equal(r.code, 0, r.out);
export const fails = (r, pattern) => { assert.equal(r.code, 1, r.out); assert.match(r.out, pattern); };
export const setup = () => {
  const team = remote({ 'rules/a.md': 'Team rule.\r\n', ...skill('shared', 'team'), ...skill('team-only', 'team') });
  const mine = remote({ 'rules/a.md': 'Private rule.\n', ...skill('shared', 'private') });
  return { team, mine, box: pc([['team', team.url], ['private', mine.url, '--push']]) };
};
