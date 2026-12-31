# instruction-sync

Installs agent skills and rules from Git repos into Claude Code and Codex, on every PC you use.
This repo holds only the tool. Your instructions stay in your own repos.

Needs Node 22 or newer and Git 2.34 or newer. A source with `--push` needs Git 2.38. It has no other dependencies. The tests run on
Windows, Ubuntu and macOS. It is in daily use on Windows and Ubuntu.

## A source repo

```
rules/*.md            loaded in every session, in filename order
skills/<name>/SKILL.md   plus any files the skill uses
```

Other files are ignored. Typical sources are one repo shared by a team and one private repo per
person. The tool copies something from one source to another only when you ask, with `copies merge`.

## Set up

Clone this repo and keep the folder: the service runs from it. To update the tool, pull.

```
git clone https://github.com/HristoKolev/instruction-sync.git
cd instruction-sync
```

```
node sync.mjs add team <git-url>
node sync.mjs add private <git-url> --push
node sync.mjs
```

Later sources win: a private skill replaces a team skill of the same name, and private rules load
last. Order them in `~/.instruction-sync/config.json`. Keep tokens out of the URLs, because error
messages show them.

To leave something out on one machine, name it in that machine's `config.json`. Use it when a project
has a skill of the same name: in Claude Code your personal one would replace the project's.

```json
"leaveOut": ["code-review", "drafts.md"]
```

To use only the skills of a source, leave out all its rule files. The rules then don't say that it is installed.

### Rules for some machines only

A rule file can name the machines it is for, by host name. `*` stands for any text, and upper and lower case are the same:

```
---
hosts: build-*, my-laptop
---
```

The other machines leave the file out. The front matter itself is not installed. Update the tool on all machines before you
add the first such file, because versions before 0.4.0 install it everywhere.

A file with front matter but without a valid `hosts:` line, for example because of a typing error, reaches no machine, and
every sync reports it. Versions before 0.5.0 install such a file everywhere.

### Pushing changes

- **Without `--push`** a source is only pulled. If an agent edits one of its files, the edit stays
  in your checkout and every sync reminds you. Commit it on a branch there, open a pull request and
  switch back to main. Until you do, that source is not updated and its rules stay as installed.
- **With `--push`** every change in the checkout is committed and pushed, so use it only for a
  private repo. Commits use your normal Git settings. If yours require a signature that needs a
  prompt, turn signing off in that checkout or the service can't commit.

## What a sync does

1. Updates each checkout in `~/.instruction-sync/sources/<name>`.
2. Links every skill into `~/.claude/skills` and `~/.agents/skills`. These are links, so an edit
   to an installed skill is an edit to its checkout.
3. Writes the rules to `~/.claude/rules/instruction-sync.md` and to a marked block at the top of
   `~/.codex/AGENTS.md`. The block says `Team instructions: installed` for a source named `team`.

A client that isn't installed is skipped, and a sync that finds neither reports that as a problem. Start a
new client once, then sync again. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are respected.

It leaves alone whatever it didn't create: your own skills, `CLAUDE.md`, settings, hooks, and your
text in `AGENTS.md` outside the block. If something is in the way, or a rules block was edited by
hand, it reports that and doesn't overwrite it. A rule file that can't be read is left out and reported.
A failed download or a conflict keeps the version you have.

It does not install hooks or check what a skill does. Anyone who can push to a source's main branch
can change what your agents do, so protect that branch.

### Conflicts and unfinished merges

A sync finds a conflict before any file changes, so its own merges never leave conflict markers. **Solve the conflict in
a clone of your own, not in `~/.instruction-sync/sources/<name>`,** because your agents read that folder:

```
git clone <git-url> <folder>
git -C <folder> pull --no-rebase "<path of ~/.instruction-sync/sources/<name>>" HEAD
```

The second command brings in the commits of this PC that are not pushed yet. Solve the conflict there, commit, push and
sync again. The problem that the sync reports has both commands with the real URL and path.

While a source has an unfinished merge or rebase, or is on another branch, the sync does not update it and keeps its rules
as they were installed. The other sources are updated as usual. **This does not protect skills.** They are links into that
folder, so your agents see each file as it is there at that moment, conflict markers included. A skill that the other branch
does not have is unlinked until you switch back.

## When something you override changes

Your private rules and skills can override the team's. To hear when the team's version changes, record what you override:

```
node sync.mjs reviewed team/docs/testing.md#reproduce-before-fixing
node sync.mjs reviewed team/skills/code-review
```

A target is a file, a skill folder, or one section of a Markdown file, named like its heading's link on GitHub. After a
change every sync prints a `REVIEW` line with the command that shows the difference, until you compare the two and run
`reviewed` for that target again. Without a target it marks everything as reviewed.

The list is `overrides.json` in your last source with `--push`, so a review on one PC counts on all of them.

## Copies in more than one source

Sometimes two sources need the same skill or file, for example when your work PCs install the team's repo and your home PCs
only your private one. Keep it at the same path in both, and record it once:

```
node sync.mjs copies add skills/code-review team private
```

From then on every sync prints a `REVIEW` line when one of the two changed and the other has not got the change. Nothing is
copied by itself. To bring the change over, merge it into a clone of the other source:

```
git clone <git-url of private> <folder>
node sync.mjs copies merge skills/code-review team private --into=<folder>
```

Read the result in `<folder>` and take out what does not belong in that source. Commit and push it there, or open a pull
request. Then sync and run `node sync.mjs copies done`, which records both as in line.

- **It is a merge, not an overwrite.** Lines that differ on purpose stay, and so does a file that one copy left out.
  Paths such as `~/.instruction-sync/sources/team/` are changed to the other source's name.
- **When both changed the same lines**, it writes nothing to that file and prints the command that shows the change.
- **It never merges into `~/.instruction-sync/sources/`.** With `--push`, the next sync would publish the result from there
  before anybody has read it, and Git keeps a published text also after you remove it.
- **To keep a difference that is still open,** run `copies done <path>`. It records both as in line without a check.

The list is `copies.json` in your last source with `--push`. A machine needs both sources to compare them. One that should
not install the other source can still download it: `node sync.mjs add team <git-url> --no-install`, or `"install": false`
in `config.json`.

## Commands

| Command | |
|---|---|
| `sync` | The default. Exit code 1 means there is a problem to look at. |
| `status` | The sources, and the notes, reviews and problems from the last sync. |
| `add <name> <git-url> [--push] [--no-install]` | Adds a source. |
| `reviewed [<source>/<path>[#<heading>]]` | Records what you override, at its current version. |
| `copies` | The list of copies. Also `copies add`, `copies merge` and `copies done`, see above. |
| `service install [minutes]` | Optional. Runs `sync` in the background, every 5 minutes by default. Windows only; elsewhere it prints a crontab line, which uses the `node` of your login shell. |
| `service remove` | Stops that. |
| `uninstall` | Removes the links and rules. Checkouts stay, because they may hold unpushed work. |

The service opens no window and never asks for a sign-in. To hear about problems and changes to
review, add a command to `config.json`. It gets the message as its last argument, once for each new one. An unreachable
remote counts only after a day. A sync that you or an agent start by hand prints its problems, and the service still notifies
you of them. The service also notifies you when an error stops the whole sync. If `config.json` itself can't be read, it uses
the command from the last run.

```json
"notify": ["cmd.exe", "/c", "C:\\path\\to\\notify.cmd"]
```

## Writing skills for it

- Both clients read the same `SKILL.md`. Claude-only fields are fine there. Codex-only settings go
  in the skill's `agents/openai.yaml`.
- A skill must not link to files outside its own folder with `../`. On Windows such a path is
  resolved by most programs from the link, not from the checkout. Use
  `~/.instruction-sync/sources/<name>/...` instead.

## Tests

`npm test` runs the command against real Git repos and temporary home folders. On Windows it also
registers, runs and removes one test task.

## License

[MIT](LICENSE)
