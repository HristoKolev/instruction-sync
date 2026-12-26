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

const show = p => p.startsWith(HOME + path.sep) ? `~/${path.relative(HOME, p).replaceAll('\\', '/')}` : p;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const lstat = p => fs.lstatSync(p, { throwIfNoEntry: false });
const readText = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
const readJson = (p, fallback) => { try { return JSON.parse(readText(p)); } catch (e) { if (e.code === 'ENOENT') return fallback; throw new UserError(`Can't read ${show(p)}: ${e.message}`); } };

function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const temp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, p);
}

// ---- Configuration

function readConfig() {
  const config = readJson(CONFIG, { sources: [] });
  if (!Array.isArray(config.sources)) throw new UserError(`${show(CONFIG)} needs a "sources" list.`);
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
    fs.renameSync(temp, dir);
    return true;
  }
  const run = (...args) => git(dir, ...args);
  const must = (what, ...args) => { const r = run(...args); if (!r.ok) throw new UserError(`${name}: ${what}: ${r.reason}`); return r.out; };

  if (path.resolve(must('not a Git checkout', 'rev-parse', '--show-toplevel')) !== path.resolve(fs.realpathSync.native(dir))) throw new UserError(`${name}: ${show(dir)} is not a Git checkout`);
  const actual = must('no remote', 'config', 'remote.origin.url');
  if (actual !== url) throw new UserError(`${name}: ${show(dir)} was cloned from ${actual}, not ${url}. Move that folder away to clone again.`);
  const gitDir = must('not a Git checkout', 'rev-parse', '--absolute-git-dir');
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some(f => fs.existsSync(path.join(gitDir, f)))) throw new UserError(`${name}: a merge or rebase is unfinished in ${show(dir)}`);
  const branch = run('symbolic-ref', '--short', 'HEAD').out || 'no branch';
  const main = run('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').out.replace(/^origin\//, '');
  if (main && branch !== main) throw new UserError(`${name}: ${show(dir)} is on ${branch}, not ${main}, so it was not updated`);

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
    if (trial.status === 1) throw new UserError(`${name}: changes on this PC conflict with changes from another PC. Merge them in ${show(dir)}`);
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
function leaveOut(config, report) {
  const names = [].concat(config.leaveOut ?? []);
  const known = new Set(config.sources.flatMap(s => ['skills', 'rules'].flatMap(d => { const dir = path.join(SOURCES, s.name, d); return fs.existsSync(dir) ? fs.readdirSync(dir) : []; })));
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

function buildRules(sources, left) {
  const title = name => name[0].toUpperCase() + name.slice(1);
  const list = sources.map(s => `- ${s.name}: \`${show(path.join(SOURCES, s.name))}\`${s.push ? '' : ' (changes need a pull request)'}`);
  const body = sources.map(s => [`${title(s.name)} instructions: installed`, ...ruleFiles(s.name).filter(f => !left.has(path.basename(f))).map(f => readText(f).trim())].join('\n\n'));
  return [
    `The instructions in this block are installed from these folders. To change one, edit its file under \`rules/\` there, not here. If two conflict, the later one wins.\n\n${list.join('\n')}`,
    ...body,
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
  for (const { name: source } of sources) {
    const dir = path.join(SOURCES, source, 'skills');
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || left.has(entry.name)) continue;
      if (!fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))) { report.note(`${source}: skills/${entry.name} has no SKILL.md, so it was not installed`); continue; }
      if (skills.has(entry.name)) report.note(`skill ${entry.name}: ${source} replaces ${skills.get(entry.name).source}`);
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

function sync({ background }) {
  const config = readConfig();
  if (!config.sources.length) throw new UserError('No sources yet. Add one: instruction-sync add <name> <git-url> [--push]');
  const last = readJson(LAST_RUN, {});
  const now = Date.now(), reached = {};
  const changes = [], notes = [], problems = [], temporary = [];
  const report = {
    change: m => changes.push(m), note: m => notes.push(m), problem: m => problems.push(m),
    // A laptop is often offline; that is worth a notification only after a day.
    offline: (name, m) => { problems.push(m); if (now - (last.reached?.[name] ?? 0) < DAY) temporary.push(m); },
  };

  const git = gitRunner(background);
  for (const source of config.sources) {
    let ok = false;
    try { ok = updateSource(source, git, report); } catch (e) { report.problem(e.message); }
    reached[source.name] = ok ? now : last.reached?.[source.name];
  }

  const missing = config.sources.filter(s => !fs.existsSync(path.join(SOURCES, s.name)));
  if (missing.length) {
    report.problem(`Nothing was installed or changed, because ${missing.map(s => s.name).join(' and ')} could not be downloaded`);
  } else {
    const left = leaveOut(config, report), skills = findSkills(config.sources, left, report), rules = buildRules(config.sources, left);
    for (const client of CLIENTS.filter(c => fs.existsSync(c.home))) {
      // One locked or read-only file must not stop the rest.
      for (const step of [() => installSkills(client.skills, skills, report), () => installRules(client.rules, rules, report)]) {
        try { step(); } catch (e) { report.problem(e.message); }
      }
    }
    const override = path.join(CODEX, 'AGENTS.override.md');
    if (fs.existsSync(override) && readText(override).trim()) report.problem(`${show(override)} makes Codex ignore AGENTS.md, so the rules don't reach it`);
  }

  const lasting = problems.filter(p => !temporary.includes(p));
  if (background && config.notify && lasting.length && JSON.stringify(lasting) !== JSON.stringify(last.notified)) {
    const [command, ...args] = config.notify;
    spawnSync(command, [...args, `instruction-sync: ${plural(lasting.length, 'problem')}. Run instruction-sync status`], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
  }
  writeFile(LAST_RUN, JSON.stringify({ time: now, reached, notes, problems, notified: lasting }, null, 2));
  for (const c of changes) console.log(c);
  print(notes, problems);
  if (!changes.length && !problems.length) console.log('Up to date.');
  return problems.length ? 1 : 0;
}

function print(notes, problems) {
  for (const n of notes) console.log(`note: ${n}`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
}

function status() {
  const last = readJson(LAST_RUN, null);
  for (const s of readConfig().sources) console.log(`${s.name}: ${s.url} (${s.push ? 'pull and push' : 'pull only'})`);
  if (!last) { console.log('Never synced.'); return 0; }
  console.log(`Last sync: ${new Date(last.time).toLocaleString()}`);
  print(last.notes, last.problems);
  return last.problems.length ? 1 : 0;
}

function add(name, url, { push }) {
  if (!name || !url) throw new UserError('Usage: instruction-sync add <name> <git-url> [--push]');
  const before = lstat(CONFIG) ? readText(CONFIG) : null;
  const config = readConfig();
  config.sources.push({ name, url, ...(push && { push: true }) });
  writeFile(CONFIG, JSON.stringify(config, null, 2) + '\n');
  try { readConfig(); } catch (e) { if (before === null) fs.unlinkSync(CONFIG); else writeFile(CONFIG, before); throw e; }
  console.log(`Sources, later ones win: ${config.sources.map(s => s.name).join(', ')}`);
  return 0;
}

function uninstall() {
  const problems = [], report = { change: m => console.log(m), note() {}, problem: m => problems.push(m) };
  for (const client of CLIENTS) { installSkills(client.skills, new Map(), report); installRules(client.rules, null, report); }
  console.log(`Removed the links and rules. Your checkouts are still in ${show(SOURCES)}.`);
  print([], problems);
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

function service(action, minutes = '30') {
  if (!['install', 'remove'].includes(action) || !/^[1-9]\d{0,3}$/.test(minutes)) throw new UserError('Usage: instruction-sync service install [minutes] | remove');
  if (process.platform !== 'win32') {
    throw new UserError(`The service is only built for Windows. Elsewhere, add this line with crontab -e:\n*/${minutes} * * * * "${process.execPath}" "${fileURLToPath(import.meta.url)}" sync --background`);
  }
  const script = action === 'install' ? taskScript(minutes) : `Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction Stop`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new UserError(`Could not ${action} the scheduled task: ${r.stderr.trim()}`);
  console.log(action === 'install' ? `Syncing every ${minutes} minutes.` : 'Service removed.');
  return 0;
}

function main(argv) {
  const flags = argv.filter(a => a.startsWith('--')), [command = 'sync', ...args] = argv.filter(a => !a.startsWith('--'));
  const unknown = flags.find(f => f !== (command === 'sync' ? '--background' : command === 'add' ? '--push' : null));
  if (!unknown) switch (command) {
    case 'sync': return withLock(() => sync({ background: flags.includes('--background') }));
    case 'add': return withLock(() => add(...args.slice(0, 2), { push: flags.includes('--push') }));
    case 'status': return status();
    case 'uninstall': return withLock(uninstall);
    case 'service': return service(...args);
  }
  throw new UserError('Usage: instruction-sync [sync | add <name> <git-url> [--push] | status | uninstall | service install [minutes] | service remove]');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UserError)) throw e;
    console.error(e.message);
    process.exitCode = 2;
  }
}
