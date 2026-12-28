# instruction-sync

Installs agent skills and rules from Git repos into Claude Code and Codex, on every PC you use.
This repo holds only the tool. Your instructions stay in your own repos.

Needs Node 22 or newer and Git 2.38 or newer. It has no other dependencies. Tested on Windows only
so far.

## A source repo

```
rules/*.md            loaded in every session, in filename order
skills/<name>/SKILL.md   plus any files the skill uses
```

Other files are ignored. Typical sources are one repo shared by a team and one private repo per
person. The tool never copies anything from one source to another.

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
"leaveOut": ["code-review", "game-modding.md"]
```

To use only the skills of a source, leave out all its rule files. The rules then don't say that it is installed.

- **Without `--push`** a source is only pulled. If an agent edits one of its files, the edit stays
  in your checkout and every sync reminds you. Commit it on a branch there, open a pull request and
  switch back to main; syncing that source waits until you do.
- **With `--push`** every change in the checkout is committed and pushed, so use it only for a
  private repo. Commits use your normal Git settings. If yours require a signature that needs a
  prompt, turn signing off in that checkout or the service can't commit.

## What a sync does

1. Updates each checkout in `~/.instruction-sync/sources/<name>`.
2. Links every skill into `~/.claude/skills` and `~/.agents/skills`. These are links, so an edit
   to an installed skill is an edit to its checkout.
3. Writes the rules to `~/.claude/rules/instruction-sync.md` and to a marked block at the top of
   `~/.codex/AGENTS.md`. The block says `Team instructions: installed` for a source named `team`.

A client that isn't installed is skipped. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are respected.

It leaves alone whatever it didn't create: your own skills, `CLAUDE.md`, settings, hooks, and your
text in `AGENTS.md` outside the block. If something is in the way, or a rules block was edited by
hand, it reports that and doesn't overwrite it. A failed download or a conflict keeps the version
you have. A conflict is found before any file changes, so no conflict markers reach your agents.

It does not install hooks or check what a skill does. Anyone who can push to a source's main branch
can change what your agents do, so protect that branch.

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

## Commands

| Command | |
|---|---|
| `sync` | The default. Exit code 1 means there is a problem to look at. |
| `status` | The sources, and the notes, reviews and problems from the last sync. |
| `add <name> <git-url> [--push]` | Adds a source. |
| `reviewed [<source>/<path>[#<heading>]]` | Records what you override, at its current version. |
| `service install [minutes]` | Optional. Runs `sync` in the background, every 30 minutes by default. Windows only; elsewhere it prints a crontab line. |
| `service remove` | Stops that. |
| `uninstall` | Removes the links and rules. Checkouts stay, because they may hold unpushed work. |

The service opens no window and never asks for a sign-in. To hear about problems and changes to
review, add a command to `config.json`. It gets the message as its last argument, once for each new one. An unreachable
remote counts only after a day.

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
