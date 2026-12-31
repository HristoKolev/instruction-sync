#!/usr/bin/env node
// Installs agent skills and rules from Git repos into Claude Code and Codex. See README.md.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const ROOT = path.join(HOME, '.instruction-sync');
const SOURCES = path.join(ROOT, 'sources');
const CONFIG = path.join(ROOT, 'config.json');
const LAST_RUN = path.join(ROOT, 'last-run.json');
const LOCK = path.join(ROOT, 'lock');
const TASK = 'instruction-sync';
const DAY = 24 * 60 * 60 * 1000;

const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CLIENTS = [
  { home: CLAUDE, rules: path.join(CLAUDE, 'rules', 'instruction-sync.md'), skills: path.join(CLAUDE, 'skills') },
  { home: CODEX, rules: path.join(CODEX, 'AGENTS.md'), skills: path.join(HOME, '.agents', 'skills') },
];

class UserError extends Error {}
// The files of a checkout are not a version that anybody released, so its rules must not be installed.
class UnsafeCheckout extends UserError {}

const show = p => p.startsWith(HOME + path.sep) ? `~/${path.relative(HOME, p).replaceAll('\\', '/')}` : p;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const lstat = p => fs.lstatSync(p, { throwIfNoEntry: false });
const readText = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
const readJson = (p, fallback) => { try { return JSON.parse(readText(p)); } catch (e) { if (e.code === 'ENOENT') return fallback; throw new UserError(`Can't read ${show(p)}: ${e.message}`); } };

// On Windows a rename fails while another program, such as a virus scanner, has the file or a file in the folder open.
// That usually lasts a moment, so try again for about 10 seconds.
function rename(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || attempt > 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const temp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  rename(temp, p);
}

// ---- Configuration

function readConfig() {
  const config = readJson(CONFIG, { sources: [] });
  if (!Array.isArray(config?.sources)) throw new UserError(`${show(CONFIG)} needs a "sources" list.`);
  const names = new Set(), urls = new Set();
  for (const { name, url } of config.sources) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) throw new UserError(`Source name "${name}" may only use lowercase letters, digits and dashes.`);
    if (typeof url !== 'string' || !url || url.startsWith('-')) throw new UserError(`Source "${name}" needs a Git URL.`);
    if (names.has(name) || urls.has(url)) throw new UserError(`Source "${name}" (${url}) is listed twice.`);
    names.add(name); urls.add(url);
  }
  return config;
}

// ---- Git

function gitRunner(background) {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  // Nobody is there to answer a sign-in prompt, so fail instead of opening one.
  if (background) Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  const run = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    const lines = `${r.stderr ?? ''}`.split('\n').map(l => l.trim()).filter(Boolean);
    const reason = r.error?.code === 'ETIMEDOUT' ? 'timed out' : r.error?.message ?? lines.find(l => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? `git exited with ${r.status}`;
    return { ok: r.status === 0, status: r.status, out: (r.stdout ?? '').trim(), reason };
  };
  return run;
}

// Brings one checkout up to date. Never leaves a half-finished merge: a conflict is detected
// before any file changes. Returns whether the remote was reached.
function updateSource({ name, url, push }, git, report) {
  const dir = path.join(SOURCES, name);
  if (!lstat(dir)) {
    const temp = `${dir}.${process.pid}.tmp`;
    // Line endings stay as committed, because skills can contain shell scripts.
    const r = git(ROOT, 'clone', '-q', '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '--', url, temp);
    if (!r.ok) { fs.rmSync(temp, { recursive: true, force: true }); report.problem(`${name}: can't clone ${url}: ${r.reason}`); return false; }
    rename(temp, dir);
    return true;
  }
  const run = (...args) => git(dir, ...args);
  const must = (what, ...args) => { const r = run(...args); if (!r.ok) throw new UserError(`${name}: ${what}: ${r.reason}`); return r.out; };

  if (path.resolve(must('not a Git checkout', 'rev-parse', '--show-toplevel')) !== path.resolve(fs.realpathSync.native(dir))) throw new UserError(`${name}: ${show(dir)} is not a Git checkout`);
  const actual = must('no remote', 'config', 'remote.origin.url');
  if (actual !== url) throw new UserError(`${name}: ${show(dir)} was cloned from ${actual}, not ${url}. Move that folder away to clone again.`);
  const gitDir = must('not a Git checkout', 'rev-parse', '--absolute-git-dir');
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some(f => fs.existsSync(path.join(gitDir, f))) || run('ls-files', '--unmerged').out) {
    throw new UnsafeCheckout(`${name}: a merge or rebase is unfinished in ${show(dir)}, so it was not updated and its rules stay as installed. Finish or abort it. Next time merge in a clone of your own, because agents read this folder`);
  }
  const branch = run('symbolic-ref', '--short', 'HEAD').out || 'no branch';
  const main = run('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').out.replace(/^origin\//, '');
  if (main && branch !== main) throw new UnsafeCheckout(`${name}: ${show(dir)} is on ${branch}, not ${main}, so it was not updated and its rules stay as installed`);

  if (push) {
    must("can't stage changes", 'add', '-A');
    if (!run('diff', '--cached', '--quiet').ok) must("can't commit changes", 'commit', '-q', '-m', `Sync from ${os.hostname()}`);
  }
  const fetched = run('fetch', '-q', 'origin');
  if (!fetched.ok) { report.offline(name, `${name}: can't reach the remote: ${fetched.reason}`); return false; }

  // A new, still empty remote.
  if (push && !run('rev-parse', '-q', '--verify', '@{u}').ok) {
    if (run('rev-parse', '-q', '--verify', 'HEAD').ok) { must("can't push", 'push', '-q', '-u', 'origin', 'HEAD'); report.change(`${name}: pushed your changes`); }
    return true;
  }

  const count = () => must('no upstream branch', 'rev-list', '--left-right', '--count', 'HEAD...@{u}').split(/\s+/).map(Number);
  let [ahead, behind] = count();
  if (behind && ahead && push) {
    const trial = run('merge-tree', '--write-tree', 'HEAD', '@{u}');
    if (trial.status === 1) throw new UserError(`${name}: changes on this PC conflict with changes from another PC. Merge them in a clone of your own, because agents read ${show(dir)}: git clone ${url} <folder>, then git -C <folder> pull --no-rebase "${dir}" HEAD. Solve the conflict there, commit, push and sync again`);
    if (!trial.ok) throw new UserError(`${name}: can't check for conflicts: ${trial.reason}`);
    const merged = run('merge', '-q', '--no-edit', '@{u}');
    if (!merged.ok) { run('merge', '--abort'); throw new UserError(`${name}: can't merge: ${merged.reason}`); } // for example, signing failed
  } else if (behind) {
    must("can't update", 'merge', '-q', '--ff-only', '@{u}');
  }
  [ahead] = count();
  if (push && ahead) { must("can't push", 'push', '-q', 'origin', 'HEAD'); report.change(`${name}: pushed your changes`); }
  if (!push) {
    const files = must("can't read changes", 'status', '--porcelain').split('\n').filter(Boolean).length;
    if (files) report.note(`${name}: ${plural(files, 'changed file')} in ${show(dir)} not yet in a pull request`);
    if (ahead) report.note(`${name}: ${plural(ahead, 'local commit')} in ${show(dir)} not yet in a pull request`);
  }
  return true;
}

// ---- What this machine leaves out

// `leaveOut` in config.json: names of skills and rule files, from any source, that are not installed on this machine.
function leaveOut(sources, config, report) {
  const names = [].concat(config.leaveOut ?? []);
  const known = new Set(sources.flatMap(s => ['skills', 'rules'].flatMap(d => { const dir = path.join(SOURCES, s.name, d); return fs.existsSync(dir) ? fs.readdirSync(dir) : []; })));
  for (const name of names) if (!known.has(name)) report.note(`leaveOut in config.json names ${name}, which no source has`);
  return new Set(names);
}

// ---- Rules

const BEGIN = '<!-- instruction-sync:begin ', END = '<!-- instruction-sync:end -->\n';
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);

function ruleFiles(name) {
  const dir = path.join(SOURCES, name, 'rules');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => path.join(dir, f)) : [];
}

// `hosts: build-*, my-pc` in the front matter of a rule file: only these machines get it. Null on the others.
// Any other front matter is probably a typing error in that line, so no machine gets the file.
function ruleText(file, report) {
  let text;
  try { text = readText(file); } catch (e) { report.problem(`${show(file)} can't be read, so it was left out: ${e.message}`); return null; }
  const front = /^---\n([\s\S]*?)\n---(\n|$)/.exec(text), hosts = front && /^hosts:(.*)$/m.exec(front[1]);
  if (!hosts) {
    if (!/^\s*---[ \t]*(\n|$)/.test(text)) return text.trim();
    report.problem(`${show(file)} has front matter without a valid "hosts:" line, so no machine gets it`);
    return null;
  }
  const names = hosts[1].replace(/[[\]"']/g, '').split(',').map(n => n.trim()).filter(Boolean);
  if (!names.length) report.problem(`${show(file)} names no host after "hosts:", so no machine gets it`);
  const here = names.some(n => new RegExp(`^${n.replace(/[.+?^${}()|\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i').test(os.hostname()));
  return here ? text.slice(front[0].length).trim() : null;
}

// The rules of each source, as they go into the block. A source in `unsafe` keeps those of the last run, in `before`.
function readRules(sources, left, unsafe, before, report) {
  const title = name => name[0].toUpperCase() + name.slice(1);
  return Object.fromEntries(sources.flatMap(({ name }) => {
    if (unsafe.has(name)) return name in before ? [[name, before[name]]] : [];
    const files = ruleFiles(name), kept = files.filter(f => !left.has(path.basename(f))).map(f => ruleText(f, report)).filter(t => t !== null);
    // Projects look for this line to know that a source's rules are loaded.
    return [[name, files.length && !kept.length ? null : [`${title(name)} instructions: installed`, ...kept].join('\n\n')]];
  }));
}

function buildRules(sources, rules) {
  const list = sources.map(s => `- ${s.name}: \`${show(path.join(SOURCES, s.name))}\`${s.push ? '' : ' (changes need a pull request)'}`);
  return [
    `The instructions in this block are installed from these folders. To change one, edit its file under \`rules/\` there, not here. If two conflict, the later one wins.\n\n${list.join('\n')}`,
    ...sources.map(s => rules[s.name]).filter(t => t !== null),
  ].join('\n\n') + '\n';
}

// Splits a file into our block and everything else.
function splitBlock(text) {
  const start = text.indexOf(BEGIN), end = text.lastIndexOf(END);
  if (start < 0 && end < 0) return { rest: text, block: null };
  const head = text.indexOf(' -->\n', start);
  if (start < 0 || head < 0 || end < head) return { broken: true };
  const block = text.slice(head + 5, end);
  return { block, edited: hash(block) !== text.slice(start + BEGIN.length, head), rest: text.slice(0, start) + text.slice(end + END.length) };
}

// Replaces our block in a client's file, or removes it when `block` is null. Text outside the
// block is the user's and stays.
function installRules(file, block, report) {
  const stat = lstat(file);
  if (!stat && block === null) return;
  if (stat && !stat.isFile()) { report.problem(`${show(file)} is a link, so it was left alone. Replace it with a normal file to install rules there.`); return; }
  const text = stat ? readText(file) : '';
  const { broken, edited, rest } = splitBlock(text);
  if (broken) { report.problem(`${show(file)}: the instruction-sync markers are damaged. Remove them and sync again.`); return; }
  if (edited) { report.problem(`${show(file)}: the installed block was edited. Move the edit to its source, delete the block and sync again.`); return; }
  if (block === null) {
    if (rest === text) return;
    if (rest.trim()) writeFile(file, rest.replace(/^\n/, '')); else fs.unlinkSync(file);
    return;
  }
  const own = rest.replace(/^\n+/, '');
  const next = `${BEGIN}${hash(block)} -->\n${block}${END}${own ? `\n${own}` : ''}`;
  if (next === text) return;
  writeFile(file, next);
  report.change(`updated ${show(file)}`);
}

// ---- Skills

// A link is ours when it points into the sources folder. Returns its target, or null.
function ourLink(p) {
  if (!lstat(p)?.isSymbolicLink()) return null;
  const target = path.resolve(path.dirname(p), fs.readlinkSync(p).replace(/^\\\\\?\\/, ''));
  const relative = path.relative(SOURCES, target);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? target : null;
}

function findSkills(sources, left, report) {
  const skills = new Map();
  for (const { name: source, push } of sources) {
    const dir = path.join(SOURCES, source, 'skills');
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || left.has(entry.name)) continue;
      if (!fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))) { report.note(`${source}: skills/${entry.name} has no SKILL.md, so it was not installed`); continue; }
      if (skills.has(entry.name)) {
        const target = `${skills.get(entry.name).source}/skills/${entry.name}`, recorded = sources.some(s => s.push && target in readJson(overridesFile(s), {}));
        report.note(`skill ${entry.name}: ${source} replaces ${skills.get(entry.name).source}${push && !recorded ? `. To hear when that one changes, run: instruction-sync reviewed ${target}` : ''}`);
      }
      skills.set(entry.name, { source, target: path.join(dir, entry.name) });
    }
  }
  return skills;
}

function installSkills(dir, skills, report) {
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const p = path.join(dir, name), target = ourLink(p);
    if (!target || (skills.has(name) && path.relative(skills.get(name).target, target) === '')) continue;
    fs.unlinkSync(p); // removes the link, never what it points to
    report.change(`unlinked ${show(p)}`);
  }
  for (const [name, { target }] of skills) {
    const p = path.join(dir, name);
    if (ourLink(p)) continue;
    if (lstat(p)) { report.problem(`${show(p)} already exists and is not from instruction-sync, so skill ${name} was not installed there`); continue; }
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(target, p, 'junction'); // junctions need no admin rights on Windows; ignored elsewhere
    report.change(`linked ${show(p)}`);
  }
}

// ---- What you override

// `overrides.json` in a source with push: a rule file, section or skill of an earlier source that this one overrides, and
// the commit at which somebody last compared the two. It is in the repo, so a review on one PC counts on all.
const overridesFile = source => path.join(SOURCES, source.name, 'overrides.json');

function section(text, slug) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  let level = 0, start = -1, fenced = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const [, marks, title] = (!fenced && /^(#{1,6})\s+(.+?)\s*#*$/.exec(line)) || [];
    if (!marks) continue;
    if (start >= 0 && marks.length <= level) return lines.slice(start, i).join('\n').trim();
    if (start < 0 && title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-') === slug) { level = marks.length; start = i; }
  }
  return start < 0 ? null : lines.slice(start).join('\n').trim();
}

// Splits `<source>/<path>[#<heading>]`. Returns null when no source of this machine has that name.
function parseTarget(target, sources) {
  const [, name, file, slug] = /^([a-z0-9-]+)\/([^#]+?)\/?(?:#(.+))?$/.exec(target) ?? [];
  if (!file || file.split('/').includes('..')) throw new UserError(`"${target}" is not of the form <source>/<path> or <source>/<path>#<heading>.`);
  if (!sources.some(s => s.name === name)) return null;
  const dir = path.join(SOURCES, name);
  // What a commit has there: the ID of a file or folder, or the text of a section. Null when there is nothing.
  const at = (git, commit) => { const r = git(dir, ...(slug ? ['show', `${commit}:${file}`] : ['rev-parse', '-q', '--verify', `${commit}:${file}`])); return !r.ok ? null : slug ? section(r.out, slug) : r.out; };
  return { name, dir, file, at };
}

function checkOverrides(sources, git, reached, report) {
  for (const source of sources.filter(s => s.push)) {
    for (const [target, commit] of Object.entries(readJson(overridesFile(source), {}))) {
      const t = parseTarget(target, sources);
      if (!t) continue;
      const known = git(t.dir, 'cat-file', '-e', `${commit}^{commit}`).ok;
      // Reviewed on another PC, at a version that this one doesn't have yet.
      if (known ? git(t.dir, 'merge-base', '--is-ancestor', 'HEAD', commit).ok : !reached(t.name)) continue;
      const now = t.at(git, 'HEAD');
      if (known && now === t.at(git, commit)) continue;
      report.review(`${target} ${now === null ? 'is gone' : 'changed'}, and ${source.name} overrides it. ${known ? `Compare: git -C "${t.dir}" diff ${commit.slice(0, 10)} HEAD -- ${t.file}. ` : ''}Then run: instruction-sync reviewed ${target}`);
    }
  }
}

function reviewed(targets) {
  const sources = readConfig().sources.filter(s => s.install !== false), git = gitRunner(false), source = sources.findLast(s => s.push);
  if (!source) throw new UserError('This needs a source added with --push, to keep the list of what you override.');
  const entries = readJson(overridesFile(source), {});
  for (const target of targets.length ? targets : Object.keys(entries)) {
    const t = parseTarget(target, sources);
    if (!t) { if (targets.length) throw new UserError(`"${target}": there is no source of that name.`); continue; }
    if (t.at(git, 'HEAD') !== null) entries[target] = git(t.dir, 'rev-parse', 'HEAD').out;
    else if (entries[target]) delete entries[target];
    else throw new UserError(`"${target}" does not exist.`);
  }
  writeFile(overridesFile(source), JSON.stringify(Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + '\n');
  console.log(`Recorded in ${show(overridesFile(source))}. The next sync pushes it.`);
  return 0;
}

// ---- Copies

// `copies.json` in a source with push: files or folders that exist in several sources, at the same path, and for each source
// the commit at which the copies were last brought in line. `"skills/x": { "team": "<commit>", "private": "<commit>" }`
const copiesFile = source => path.join(SOURCES, source.name, 'copies.json');
const listCopies = sources => sources.filter(s => s.push).flatMap(owner => Object.entries(readJson(copiesFile(owner), {})).map(([item, commits]) => ({ owner, item, commits })));
const within = (dir, p) => { const relative = path.relative(dir, p); return !relative.startsWith('..') && !path.isAbsolute(relative); }; // another drive gives an absolute path
const isText = buffer => !buffer.includes(0);
const inside = (dir, item) => { const p = path.resolve(dir, item); if (path.relative(dir, p).startsWith('..') || p === path.resolve(dir)) throw new UserError(`"${item}" is not a path inside a source.`); return p; };

// What changed in `from` since the copies were last in line and is not in `to` yet. Differences that `to` already had stay.
function pendingChanges({ item, commits }, from, to, into, git) {
  const dir = path.join(SOURCES, from), base = commits[from];
  const raw = (commit, file) => { const r = spawnSync('git', ['show', `${commit}:${file}`], { cwd: dir, windowsHide: true, maxBuffer: 2 ** 28 }); return r.status === 0 ? r.stdout : null; };
  // A copy names its own source in the paths to installed files.
  const renamed = b => b && isText(b) ? Buffer.from(b.toString('utf8').replaceAll('\r\n', '\n').replaceAll(`sources/${from}/`, `sources/${to}/`)) : b;
  const changed = git(dir, '-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', base, 'HEAD', '--', item);
  if (!changed.ok) throw new UserError(`${from}: can't compare ${item}: ${changed.reason}`);
  const result = [];
  for (const file of changed.out.split('\n').filter(Boolean)) {
    const target = inside(into, file), found = fs.existsSync(target) ? fs.readFileSync(target) : null, crlf = !!found && isText(found) && found.includes('\r\n');
    const ours = crlf ? Buffer.from(found.toString('utf8').replaceAll('\r\n', '\n')) : found, before = renamed(raw(base, file)), after = renamed(raw('HEAD', file));
    const same = (a, b) => a === b || (!!a && !!b && a.equals(b)), add = (text, conflict = false) => result.push({ file, target, conflict, text: text && crlf ? Buffer.from(text.toString('utf8').replaceAll('\n', '\r\n')) : text });
    if (same(ours, after) || (before && !ours)) continue; // already there, or left out of this copy on purpose
    if (same(ours, before)) { add(after); continue; }
    if (!after || !ours || ![ours, after, before ?? Buffer.alloc(0)].every(isText)) { add(null, true); continue; }
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'instruction-sync-'));
    try {
      const names = [['ours', ours], ['before', before ?? ''], ['after', after]].map(([n, text]) => { const f = path.join(temp, n); fs.writeFileSync(f, text); return f; });
      const merged = spawnSync('git', ['merge-file', '-p', ...names], { windowsHide: true, maxBuffer: 2 ** 28 });
      if (merged.status !== 0) add(null, true); else if (!same(merged.stdout, ours)) add(merged.stdout);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  return result;
}

// Whether this machine has both sources, at a version that is not older than the one recorded.
function comparable({ commits }, from, to, sources, git) {
  return [from, to].every(name => sources.some(s => s.name === name)) && [from, to].every(name => {
    const dir = path.join(SOURCES, name);
    return git(dir, 'merge-base', '--is-ancestor', commits[name], 'HEAD').ok;
  });
}

const directions = commits => Object.keys(commits).flatMap(from => Object.keys(commits).filter(to => to !== from).map(to => [from, to]));

function checkCopies(sources, git, report) {
  for (const copy of listCopies(sources)) for (const [from, to] of directions(copy.commits)) {
    if (!comparable(copy, from, to, sources, git)) continue;
    const changes = pendingChanges(copy, from, to, path.join(SOURCES, to), git);
    if (changes.length) report.review(`${copy.item} changed in ${from}, and ${to} has a copy (${plural(changes.length, 'file')}). Merge it into a clone of ${to}: instruction-sync copies merge ${copy.item} ${from} ${to} --into=<folder>`);
  }
}

function copies([action, item, from, to], into) {
  const { sources } = readConfig(), git = gitRunner(false), all = listCopies(sources), head = name => git(path.join(SOURCES, name), 'rev-parse', 'HEAD').out;
  const save = (owner, change) => { const entries = readJson(copiesFile(owner), {}); change(entries); writeFile(copiesFile(owner), JSON.stringify(Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + '\n'); };
  const known = name => { if (!sources.some(s => s.name === name)) throw new UserError(`There is no source named "${name}".`); };
  const find = () => all.find(c => c.item === item) ?? (() => { throw new UserError(`"${item}" is not in the list of copies.`); })();

  if (!action) {
    for (const c of all) console.log(`${c.item}: ${Object.keys(c.commits).join(', ')}`);
    return 0;
  }
  if (action === 'add' && item && from && to) {
    [from, to].forEach(known);
    const owner = sources.findLast(s => s.push);
    if (!owner) throw new UserError('This needs a source added with --push, to keep the list of copies.');
    for (const name of [from, to]) if (!fs.existsSync(inside(path.join(SOURCES, name), item))) throw new UserError(`${name} has no ${item}.`);
    save(owner, e => { e[item] = { ...e[item], [from]: head(from), [to]: head(to) }; });
    console.log(`Recorded ${item} in ${show(copiesFile(owner))}.`);
    return 0;
  }
  if (action === 'merge' && item && from && to) {
    const copy = find();
    [from, to].forEach(known);
    if (!copy.commits[from] || !copy.commits[to]) throw new UserError(`${item} is not a copy between ${from} and ${to}.`);
    const { url, push } = sources.find(s => s.name === to), folder = into && path.resolve(into);
    if (folder && !fs.existsSync(folder)) throw new UserError(`There is no folder ${folder}.`);
    // Never into the checkout itself: agents read it, and with push the next sync publishes whatever is there.
    if (!folder || within(fs.realpathSync.native(path.join(SOURCES, to)), fs.realpathSync.native(folder))) throw new UserError(`${push ? 'The next sync would publish the result before anybody has read it' : `${to} is only downloaded here`}. Merge into a clone of ${to}: git clone ${url} <folder>, then run this again with --into=<folder>. Read the result, commit and push it there, then sync.`);
    if (!comparable(copy, from, to, sources, git)) throw new UserError('The checkouts are older than the last merge. Sync first.');
    const changes = pendingChanges(copy, from, to, folder, git), dir = path.join(SOURCES, from);
    for (const { file, target, text, conflict } of changes) {
      if (conflict) { console.log(`CONFLICT: ${file} was changed in both. Nothing was written. Put the change into ${target} yourself. See it: git -C "${dir}" diff ${copy.commits[from].slice(0, 10)} HEAD -- ${file}`); continue; }
      if (text) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); } else fs.rmSync(target);
      console.log(`${text ? 'updated' : 'deleted'} ${show(target)}`);
    }
    console.log(changes.length ? `Read the result, then commit and push it in ${show(folder)}${push ? '' : ', or open a pull request'}. When ${to} has it, sync and run: instruction-sync copies done ${item}` : 'Nothing to merge.');
    return changes.some(c => c.conflict) ? 1 : 0;
  }
  if (action === 'done' && !from) {
    if (item) find();
    for (const c of item ? [find()] : all) {
      const names = Object.keys(c.commits);
      if (!names.every(name => sources.some(s => s.name === name))) { if (item) throw new UserError(`This PC does not have all sources of ${item}.`); continue; }
      const open = item ? null : directions(c.commits).find(([a, b]) => !comparable(c, a, b, sources, git) || pendingChanges(c, a, b, path.join(SOURCES, b), git).length);
      if (open) { console.log(`Left open: ${c.item}, from ${open[0]} to ${open[1]}. To keep the difference, run: instruction-sync copies done ${c.item}`); continue; }
      save(c.owner, e => { for (const name of names) e[c.item][name] = head(name); });
    }
    console.log('Recorded. The next sync pushes it.');
    return 0;
  }
  throw new UserError('Usage: instruction-sync copies [add <path> <source> <source> | merge <path> <from> <to> [--into=<folder>] | done [<path>]]');
}

// ---- Commands

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function withLock(action) {
  fs.mkdirSync(SOURCES, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const stat = lstat(LOCK);
      if (stat && (attempt || (alive(Number(fs.readFileSync(LOCK, 'utf8'))) && Date.now() - stat.mtimeMs < 30 * 60_000))) throw new UserError('Another sync is running.');
      fs.rmSync(LOCK, { force: true });
    }
  }
  try { return action(); } finally { fs.rmSync(LOCK, { force: true }); }
}

// Records a run for `status`. A background run also tells the user, once for each new list of problems and reviews. A run
// by hand leaves `notified` alone: whoever started it may not pass the problems on.
function finish(run, { background, notify, last, temporary = [] }) {
  const lasting = run.problems.filter(p => !temporary.includes(p)), open = [...lasting, ...run.reviews];
  // First the record: if that fails, a message would come again with every run.
  writeFile(LAST_RUN, JSON.stringify({ ...run, notify, notified: background ? open : last.notified }, null, 2));
  if (!background || !notify || !open.length || JSON.stringify(open) === JSON.stringify(last.notified)) return;
  const [command, ...args] = notify;
  const what = [lasting.length && plural(lasting.length, 'problem'), run.reviews.length && `${plural(run.reviews.length, 'change')} to review`].filter(Boolean).join(' and ');
  spawnSync(command, [...args, `instruction-sync: ${what}. Run instruction-sync status`], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
}

// Nobody sees the output of a background run, so an error that stops it is recorded and notified like any other problem.
function syncInBackground() {
  try { return sync({ background: true }); } catch (e) {
    let last = {}, notify;
    try { last = readJson(LAST_RUN, {}) ?? {}; } catch { /* this run replaces it */ }
    try { notify = readJson(CONFIG, {})?.notify; } catch { /* the last run knew it */ }
    finish({ time: Date.now(), reached: last.reached, rules: last.rules, notes: [], reviews: last.reviews ?? [], problems: [`The sync stopped: ${e.message}`] }, { background: true, notify: notify ?? last.notify, last });
    throw e;
  }
}

function sync({ background }) {
  const config = readConfig();
  if (!config.sources.length) throw new UserError('No sources yet. Add one: instruction-sync add <name> <git-url> [--push]');
  const last = readJson(LAST_RUN, {});
  const now = Date.now(), reached = {}, unsafe = new Set();
  let rules = last.rules;
  const changes = [], notes = [], problems = [], reviews = [], temporary = [];
  const report = {
    change: m => changes.push(m), note: m => notes.push(m), problem: m => problems.push(m), review: m => reviews.push(m),
    // A laptop is often offline; that is worth a notification only after a day.
    offline: (name, m) => { problems.push(m); if (now - (last.reached?.[name] ?? 0) < DAY) temporary.push(m); },
  };

  const git = gitRunner(background);
  for (const source of config.sources) {
    let ok = false;
    try { ok = updateSource(source, git, report); } catch (e) { report.problem(e.message); if (e instanceof UnsafeCheckout) unsafe.add(source.name); }
    reached[source.name] = ok ? now : last.reached?.[source.name];
  }

  // `"install": false` in config.json: a source that this machine only compares copies with.
  const installed = config.sources.filter(s => s.install !== false);
  const missing = config.sources.filter(s => !fs.existsSync(path.join(SOURCES, s.name)));
  if (missing.length) {
    report.problem(`Nothing was installed or changed, because ${missing.map(s => s.name).join(' and ')} could not be downloaded`);
  } else {
    const left = leaveOut(installed, config, report), skills = findSkills(installed, left, report);
    rules = readRules(installed, left, unsafe, last.rules ?? {}, report);
    const unknown = installed.filter(s => !(s.name in rules)).map(s => s.name), block = unknown.length ? null : buildRules(installed, rules);
    if (unknown.length) report.problem(`No rules were changed, because there is no record of the last good rules of ${unknown.join(' and ')}`);
    const clients = CLIENTS.filter(c => fs.existsSync(c.home));
    if (installed.length && !clients.length) report.problem(`Nothing was installed, because neither Claude Code nor Codex was found (no ${show(CLAUDE)} or ${show(CODEX)}). Start one of them once, then sync again`);
    for (const client of clients) {
      // One locked or read-only file must not stop the rest.
      for (const step of [() => installSkills(client.skills, skills, report), () => block && installRules(client.rules, block, report)]) {
        try { step(); } catch (e) { report.problem(e.message); }
      }
    }
    const override = path.join(CODEX, 'AGENTS.override.md');
    if (fs.existsSync(override) && readText(override).trim()) report.problem(`${show(override)} makes Codex ignore AGENTS.md, so the rules don't reach it`);
    for (const check of [() => checkOverrides(installed, git, name => reached[name] === now, report), () => checkCopies(config.sources, git, report)]) {
      try { check(); } catch (e) { report.problem(e.message); }
    }
  }

  finish({ time: now, reached, rules, notes, reviews, problems }, { background, notify: config.notify, last, temporary });
  for (const c of changes) console.log(c);
  print({ notes, reviews, problems });
  if (!changes.length && !reviews.length && !problems.length) console.log('Up to date.');
  return problems.length ? 1 : 0;
}

function print({ notes = [], reviews = [], problems }) {
  for (const n of notes) console.log(`note: ${n}`);
  for (const r of reviews) console.log(`REVIEW: ${r}`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
}

function status() {
  const last = readJson(LAST_RUN, null);
  for (const s of readConfig().sources) console.log(`${s.name}: ${s.url} (${s.push ? 'pull and push' : 'pull only'}${s.install === false ? ', not installed' : ''})`);
  if (!last) { console.log('Never synced.'); return 0; }
  console.log(`Last sync: ${new Date(last.time).toLocaleString()}`);
  print(last);
  return last.problems.length ? 1 : 0;
}

function add(name, url, { push, install }) {
  if (!name || !url) throw new UserError('Usage: instruction-sync add <name> <git-url> [--push] [--no-install]');
  const before = lstat(CONFIG) ? readText(CONFIG) : null;
  const config = readConfig();
  config.sources.push({ name, url, ...(push && { push: true }), ...(!install && { install: false }) });
  writeFile(CONFIG, JSON.stringify(config, null, 2) + '\n');
  try { readConfig(); } catch (e) { if (before === null) fs.unlinkSync(CONFIG); else writeFile(CONFIG, before); throw e; }
  console.log(`Sources, later ones win: ${config.sources.map(s => s.name).join(', ')}`);
  return 0;
}

function uninstall() {
  const problems = [], report = { change: m => console.log(m), note() {}, problem: m => problems.push(m) };
  for (const client of CLIENTS) { installSkills(client.skills, new Map(), report); installRules(client.rules, null, report); }
  console.log(`Removed the links and rules. Your checkouts are still in ${show(SOURCES)}.`);
  print({ problems });
  return problems.length ? 1 : 0;
}

export function taskScript(minutes, { name = TASK, trigger = true } = {}) {
  const q = s => `'${s.replaceAll("'", "''")}'`;
  // Not resolved further: with a version manager, the resolved path disappears on an upgrade.
  const node = process.execPath, script = fileURLToPath(import.meta.url);
  return [
    `$ErrorActionPreference = 'Stop'`,
    // conhost --headless gives the process a console that is never shown.
    `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${q(`--headless "${node}" "${script}" sync --background`)} -WorkingDirectory ${q(path.dirname(script))}`,
    `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20)`,
    ...(trigger ? [`$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes ${minutes})`] : []),
    `Register-ScheduledTask -TaskName ${q(name)} -Action $action -Settings $settings ${trigger ? '-Trigger $trigger ' : ''}-Force | Out-Null`,
  ].join('\n');
}

// cron knows neither the user's PATH nor their version manager. The login shell does, so an upgrade of Node does not end the updates.
// What the shell's start files print would become a mail every few minutes. The result of a run is in last-run.json.
export function cronLine(minutes, { shell = process.env.SHELL } = {}) {
  const known = /\/(bash|zsh|fish)$/.test(shell ?? '') ? shell : '/bin/sh';
  return `*/${minutes} * * * * ${known} -lic 'node "${fileURLToPath(import.meta.url)}" sync --background' >/dev/null 2>&1`;
}

function service(action, minutes = '5') {
  if (!['install', 'remove'].includes(action) || !/^[1-9]\d{0,3}$/.test(minutes)) throw new UserError('Usage: instruction-sync service install [minutes] | remove');
  if (process.platform !== 'win32') {
    throw new UserError(`The service is only built for Windows. Elsewhere, add this line with crontab -e:\n${cronLine(minutes)}`);
  }
  const script = action === 'install' ? taskScript(minutes) : `Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction Stop`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new UserError(`Could not ${action} the scheduled task: ${r.stderr.trim()}`);
  console.log(action === 'install' ? `Syncing every ${minutes} minutes.` : 'Service removed.');
  return 0;
}

function main(argv) {
  const flags = argv.filter(a => a.startsWith('--')), [command = 'sync', ...args] = argv.filter(a => !a.startsWith('--'));
  const allowed = { sync: ['--background'], add: ['--push', '--no-install'], copies: ['--into'] }[command] ?? [];
  const unknown = flags.find(f => !allowed.includes(f.split('=')[0]));
  if (!unknown) switch (command) {
    case 'sync': return withLock(() => flags.includes('--background') ? syncInBackground() : sync({ background: false }));
    case 'add': return withLock(() => add(...args.slice(0, 2), { push: flags.includes('--push'), install: !flags.includes('--no-install') }));
    case 'copies': return withLock(() => copies(args, flags.find(f => f.startsWith('--into='))?.slice('--into='.length)));
    case 'status': return status();
    case 'reviewed': return withLock(() => reviewed(args));
    case 'uninstall': return withLock(uninstall);
    case 'service': return service(...args);
  }
  throw new UserError('Usage: instruction-sync [sync | add <name> <git-url> [--push] [--no-install] | status | reviewed [<source>/<path>[#<heading>]] | copies [add | merge | done] | uninstall | service install [minutes] | service remove]');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UserError)) throw e;
    console.error(e.message);
    process.exitCode = 2;
  }
}
