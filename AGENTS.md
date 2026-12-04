# AGENTS.md

This file provides instructions for agentic coding agents operating in this
repository. It documents how to work on this codebase in the same way a human
would.

## Project Overview

- Runtime: **Deno** (TypeScript-first)
- Build Output: `dn` CLI
- Entry point:
  - `cli/main.ts`: `dn` CLI
- Package management: native Deno ESM imports (`deno.json`, `jsr.json`)
- Lockfile: `deno.lock`

Agents should assume the following applications are available in the
environment. DO NOT INSTALL THESE DEPENDENCIES YOURSELF!!! THEY ARE FOR HUMANS
TO MANAGE >:(

- deno (version >=2.6.3)
- dn
- sl
- git
- cargo

dn is built from source in the repository. If you find that dn is not available,
ask users to try running `make configure`

## Reduce Blast Radius

Agents operating in this repository are expected to:

- Run lint and type checks (or reason about them) before finalizing changes.
- Respect existing architecture and domain boundaries.
- Prefer clarity and correctness over cleverness.
- Ask before large or cross-cutting architectural changes.

When in doubt, choose the simplest solution that fits existing code.

## Verifying Changes

Run `make precommit` to format the codebase, type check, and run linters. This
command should return 0 errors before you consider a task completed. `make fmt`
enforces formatting in the repo and can be run to fix up formatting quickly.

## JSR Package Quality

This repository is published on **jsr.io**. Agents should actively optimize
changes for a high JSR package score.

Guidelines aligned with https://jsr.io/docs/publishing-packages:

- Public API surface is explicit and intentional
  - Export only supported APIs from `sdk/mod.ts`, `sdk/automation/`, and other
    entrypoints
  - Avoid leaking internal types, helpers, or file paths
- Types are complete and accurate
  - All exported symbols must be fully typed
  - No `any`, no implicit `unknown`, no widening return types
  - Prefer precise literal unions and branded types where appropriate
- Documentation is first-class
  - Every exported function, class, and type has a TSDoc comment
  - Comments describe _behavior and guarantees_, not implementation
  - Examples are short, correct, and copy-pasteable
  - Public symbols without behavior-focused TSDoc should be treated as
    incomplete
- README and docs stay in sync
  - Public behavior changes require updating the relevant page in the
    [denoise docs site](https://docs.denoise.cloud/)
  - New public APIs should be mentioned with a minimal example
- Stable module structure
  - Avoid breaking changes to exports without strong justification
  - Follow semantic versioning expectations when modifying public APIs
- Clean build and analysis
  - No unused exports
  - No dead code in published modules
  - Lint, type-check, and tests must pass before publishing

When making changes that affect the published surface, think like a package
consumer: discoverability, correctness, and clarity matter more than internal
convenience.

## Imports and Dependencies

- Use **Deno-style ESM imports only** (no CommonJS).
- Prefer JSR and Deno standard library over npm.
- Import aliases are defined in `deno.json` (e.g. `$std/`, `discord/`).

Guidelines:

- Prefer explicit imports over barrel files.
- Do not add new dependencies unless requested.
- Import order:
  1. Deno standard library from JSR
  2. JSR
  3. NPM

## TypeScript

- TypeScript is mandatory; `any` is NOT ALLOWED
- Use `interface` for extendable object shapes.
- Use `type` for unions and composition.
- Prefer type guards over casts.
- Avoid non-null assertions unless proven and commented.

### Naming Conventions

- Files: `camelCase.ts`
- Functions and variables: `camelCase`
- Classes and interfaces: `PascalCase`
- Constants: `SCREAMING_SNAKE_CASE` (true constants only)

Names should be:

- Descriptive
- Domain-oriented
- Free of abbreviations unless universally understood

Avoid one-letter variable names outside of very small scopes.

## Project Structure

_maintain parity with README.md_

- **`cli/`** - CLI entry point, subcommand implementations (kickstart, meld,
  loop, land)
  - `kickstart.ts` - Entry point for kickstart CLI workflows
  - `meld.ts` - Single-source and multi-source planning workflows
  - `loop.ts` - Iterative execution and refinement workflows
- **`CONTRIBUTING.md` / `AGENTS.md`** - Contributor and agent guidance
- **denoise docs site** - User-facing CLI documentation at
  <https://docs.denoise.cloud/> (source lives in the `denoise-docs` repository)
- **`glance/`** - Project velocity and reporting tools
  - `main.ts` - Glance CLI entry point
  - `collect.ts` - Data collection and aggregation
  - `render.ts` - Visualization and report generation
- **`kickstart/`** - End-to-end GitHub issue workflows
  - `lib.ts` - Public APIs for plan and loop phases
  - `orchestrator.ts` - Full workflow coordination and state transitions
  - `artifacts.ts` - Generated artifacts (plans, prompts, reports)
- **`sdk/`** - Public APIs for the dn project
  - `mod.ts` - Primary SDK export surface
  - `automation/` - Programmatic workflow entry points shared with the CLI
  - `types.ts` - Shared public types and contracts

## Error Handling

- Fail fast on programmer errors.
- Gracefully handle external failures (network, I/O).

Guidelines:

- Throw `Error` objects with context.
- Never swallow errors.
- Log errors only at boundaries (CLI entrypoints, Discord handlers).

Avoid broad `catch` blocks that hide root causes.

## Async and Concurrency

- Prefer `async`/`await`.
- Always `await` unless explicitly fire-and-forget.
- Consider when `Promise.all` and other `Promise` functions can be utilized to
  improve performance

## Testing Guidelines

- Tests must be deterministic and isolated.
- Prefer testing pure logic (filters, utils, SDK pieces).
- Place tests alongside behavior when reasonable, or at repo root if global.

When adding tests:

- Use clear, descriptive test names.
- Test behavior, not implementation details.

Do not add snapshot tests unless explicitly requested.

## Using dn

Use `dn` when interacting with GitHub and local plan files. `dn` is the primary
interface to this repository's workflows. Prefer it over ad-hoc scripts or
direct API calls when preparing workspaces, iterating on plans, or coordinating
changes.

Run `dn` with no arguments to discover available subcommands. For detailed
behavior and flags, see the
[dn command reference](https://docs.denoise.cloud/dn/command-reference/). Follow
the generated `dn` skill for this harness:

- Cursor: `.cursor/skills/dn/SKILL.md`
- Codex: `.agents/skills/dn/SKILL.md`
- Claude Code: `.claude/skills/dn/SKILL.md`
- OpenCode: `.opencode/skills/dn/SKILL.md`

Those files are produced by `dn init agents --skill` and checked in. The shared
outer-harness contract is in [CONTRIBUTING.md](CONTRIBUTING.md). Read repository
`dn.json` `harness_hints` at the start of a session and honor those notes.

### Repeatable flows

Default publish is local (`none`). Do not stack another kickstart on uncommitted
kickstart work.

When this session is an **IDE chat**, implement with the CLI, then **ask**
whether to commit after a local (`none`) run. If the user says yes, write the
commit with the repo VCS and omit `*.plan.md`. Do not auto-run `dn land`.

If the user asks to open/create a PR (or says `--awp` / `--publish pr`), pass
`--publish pr` and report the PR URL. If they ask for `--publish direct` (or
push to trunk as part of kickstart), pass `--publish direct` and report the
branch. Do not also commit here after those modes. If they say "publish" with no
PR vs direct, ask which.

`dn land` is for attended CLI, CI, denoise, `--issue-testplan`, RFC land, or
when the user names `dn land`. `dn sync` publishes to trunk; it is not a commit
step.

```
# End-to-end issue without a planning checkpoint
$ dn kickstart https://github.com/owner/repo/issues/123
$ dn kickstart --allow-cross-repo https://github.com/other/repo/issues/123
# then ask: commit now?

# Kickstart and open a PR
$ dn kickstart --publish pr https://github.com/owner/repo/issues/123

# Kickstart and push to the default branch
$ dn kickstart --publish direct https://github.com/owner/repo/issues/123

# Reviewable plan, then implement, then optional review on land
$ dn research https://github.com/owner/repo/issues/123   # stdout recon for IDE harness
$ dn meld 123
$ dn loop plans/issue-123.plan.md
$ dn land plans/issue-123.plan.md
$ dn sync --pr --issue 123   # or dn sync for trunk publish
```

Optional `harness.defaults.kickstart.review` in `dn.json` adds a second
implement pass (prompt from repo-root `REVIEW.md`, another path, or inline
string). Kickstart auto-skips plan and review when heuristics match; use
`--skip-review` or `DN_SKIP_REVIEW=1` to force skip. See the
[dn command reference](https://docs.denoise.cloud/dn/command-reference/).

```
# CLI/CI close-out (not the IDE default)
$ dn land plans/issue-123.plan.md
```

When the user pastes a GitHub issue URL and asks to kickstart: pass the full
URL; add `--allow-cross-repo` when the URL's `owner/repo` is not this workspace;
put extra chat guidance in `--steer`; pass `--publish pr` or `--publish direct`
when they ask for a PR or direct publish. When they iterate on code in
conversation, implement in-session and still ask before committing after a local
run.

### Few-shot examples

These examples are illustrative prompts showing how agents should think about
using the CLI. They are not exhaustive.

```
# Discover workflows
$ dn

# Create a plan from one issue or combine several sources
$ dn meld 123
$ dn meld product.md architecture.md

# Include extra files in agent prompt context
$ dn --context-file notes.md kickstart 123

# Implement or refine an existing plan
$ dn loop plans/issue-123.plan.md

# Close out completed work into VCS commits (CLI/CI; not the IDE default)
$ dn land
$ dn land --issue-testplan

# Create a new GitHub issue from a conversation
$ dn issue create --title "Brief title" --body-file description.md

# Create a new GitHub issue in a different repository
$ dn issue create --repo owner/repo --title "Brief title" --body-file description.md

# Read an issue before updating it
$ dn issue show 123

# Add a comment with updated understanding (append-only, safe default)
$ dn issue comment 123 --body-file update.md

# Replace the issue body (only when explicitly asked)
$ dn issue edit 123 --body-file revised.md

# Trigger workflow_dispatch or repository_dispatch (canonical dn templates)
$ dn workflows dispatch release.yml --ref main -f tag=v1.0.0
$ echo '{"schema_version":"1.0","dispatch_id":"'"$(uuidgen)"'","milestone":"1"}' \
  | dn workflows dispatch dn.init_stack --repo owner/repo --json
```

Guideline: if a task involves GitHub state, plans, or iteration across steps,
look for a `dn` subcommand first and structure the work around it.

### Managing GitHub issues from conversations

Agents should use `dn issue` to create, read, update, and comment on GitHub
issues directly from conversations. Users can manage their repo's issues
entirely through an agent without leaving the editor.

- **Create** new issues when you discover bugs, identify follow-up work, or the
  user asks you to file a ticket.
- **Comment** on existing issues to append refined understanding, progress
  updates, or conversation summaries. This is the safe default.
- **Edit** an existing issue's body only when the user explicitly asks to
  replace the description.
- Use `dn issue show <ref>` before editing to confirm current context.
- Use `--repo owner/repo` when the target issue or new issue belongs to a
  repository other than the current checkout.
- Use `--body-file <path>` for longer content and `--body-stdin` for short
  updates.

---

## Version Control — Sapling (`sl`), not `git`

This repo uses [Sapling](https://sapling-scm.com/) for version control. The CLI
command is `sl`, not `git`. **Never run `git` commands in this repo.** See the
[basic commands overview](https://sapling-scm.com/docs/overview/basic-commands)
for a quick reference.

### Key differences from Git

- **No staging area.** All tracked files are included when you `sl commit`. Use
  `sl add` / `sl forget` to change what is tracked.
- **Smartlog.** `sl smartlog` (or just `sl`) is the most important command — it
  replaces `git log` with a succinct view of only your relevant commits. It
  shows:
  - Important details per commit: short hash, date, author, bookmarks, title.
  - Which commits are old/landed (marked `x` with "Landed as …").
  - Your current position (`@`).
  - The graph relationship between commits.
  - The location of `main` and other remote bookmarks.
  - Your not-yet-pushed commits.

  The dashed line on the left represents `main` and elides thousands of commits
  to show just the ones relevant to you:

  ```
  $ sl
  o  5abffb8  Wednesday at 09:39  remote/main
  ╷
  ╷ @  824cbba  13 minutes ago  mary
  ╷ │  [eden] Support long paths in Windows FSCK
  ╷ │
  ╷ o  19340c0  Wednesday at 09:39  mary
  ╷ │  [eden] Close Windows file handle during Windows Fsck
  ╷ │
  ╷ o  b521925  Wednesday at 09:39  mary  #12
  ╭─╯  [eden] Use PathMap for WindowsFsck
  │
  o  2ac1861  Wednesday at 05:00  remote/stable
  ╷
  ╷ o  339f936  Jul 15 at 11:12  mary
  ╷ │  debug
  ╷ │
  ╷ x  2d4fbea [Landed as 04da3d3]  Jul 15 at 11:12  mary  #11
  ╭─╯  [sl] windows: update Python
  │
  ~
  ```

  `sl ssl` (super smartlog) fetches extra info from GitHub (PR status, CI
  checks). `sl web` opens an interactive GUI that auto-refreshes and supports
  drag-and-drop rebasing.
- **Stacks.** First-class support for editing commit stacks with `amend`,
  `fold`, `split`, and `absorb`.
- **Undo.** Most commands can be reversed with `sl undo` / `sl redo`.

### Navigation

`sl goto COMMIT` (or `sl go`) checks out a commit. The argument can be:

- A short unique-prefix hash (e.g. `b84224608`)
- A full 40-character hash
- A remote bookmark name (`main` or `remote/main`)
- A local bookmark name
- A revset expression (see below)

**Next / Prev** — move up and down a stack without remembering hashes:

```
sl prev       # check out the parent commit
sl next       # check out the child commit
sl prev 2     # move down 2 commits
sl next 3     # move up 3 commits
```

If a commit has multiple children or parents, `next`/`prev` will prompt you to
choose.

**Top / Bottom** — jump to stack endpoints:

```
sl goto top       # jump to the topmost commit in the current stack
sl goto bottom    # jump to the bottommost commit in the current stack
```

### Revsets

Revsets are a query language for specifying commits. Any command that takes a
commit argument accepts a revset expression. Common examples:

| Revset              | Meaning                                 |
| ------------------- | --------------------------------------- |
| `.`                 | Current commit (working copy parent)    |
| `.^` or `.~1`       | Parent of current commit                |
| `.~2`               | Grandparent of current commit           |
| `19340c0~-1`        | Child of `19340c0`                      |
| `draft()`           | All local (unpushed) commits            |
| `ancestors(.)`      | Current commit and all its ancestors    |
| `ancestor(., main)` | First common ancestor of `.` and `main` |
| `pr42`              | Pull request #42 (GitHub repos)         |

Run `sl help revisions` for the full language reference (operators, predicates,
and more examples).

### Common commands

| Git                           | Sapling                     |
| ----------------------------- | --------------------------- |
| `git status`                  | `sl status` / `sl st`       |
| `git diff`                    | `sl diff`                   |
| `git add FILE`                | `sl add FILE`               |
| `git commit -m "msg"`         | `sl commit -m "msg"`        |
| `git commit --amend`          | `sl amend`                  |
| `git checkout COMMIT`         | `sl goto COMMIT`            |
| `git log`                     | `sl` (smartlog)             |
| `git stash` / `git stash pop` | `sl shelve` / `sl unshelve` |
| `git rebase main`             | `sl rebase -d main`         |
| `git reset --soft HEAD^`      | `sl uncommit`               |

### Debugging & history

Unlike `git log`, `sl log` is rarely needed for day-to-day work (smartlog covers
that). It is useful for investigating deeper history:

```
sl log -l 10                   # last 10 commits in the repo
sl log file.c                  # commits that touched file.c
sl log -f file.c               # same, following renames/copies
sl log -L file.c,13:23 -p      # commits touching lines 13–23 with patches
sl log -Mp lib/                # commits touching lib/, excluding merges, with diffs
sl log -k "search term"        # commits matching a keyword (case-insensitive)
sl log -u alice                # commits by a specific user
sl log -r "a21ccf and ancestor(release_1.9)"   # check if a commit is in a release
```

Notable flags: `-p`/`--patch` (show diff), `--stat` (diffstat summary),
`-G`/`--graph` (ASCII DAG), `-T`/`--template` (custom output format),
`--removed` (include file removals).

`sl journal` (or `sl jo`) shows the history of your previously checked-out
commits — useful for finding a commit you were on earlier or recovering hidden
commits:

```
sl journal                     # history of the current checkout position
sl journal --all               # history for all bookmarks and current commit
sl journal --verbose           # include previous hash, user, timestamp
sl journal -c                  # show full commit metadata for each entry
sl journal -c --patch          # show commit metadata with diffs
```

Run `sl help COMMAND` for any command's full usage. For deeper topics:

| Help topic           | What it covers                                   |
| -------------------- | ------------------------------------------------ |
| `sl help revisions`  | Revset language: operators, predicates, examples |
| `sl help templating` | Customizing log/smartlog output with templates   |
| `sl help filesets`   | Selecting files by characteristics (`set:`)      |
| `sl help patterns`   | File name pattern syntax (glob, re:, path:)      |
| `sl help glossary`   | Definitions of common Sapling terms              |

### Workflow: `dn sync`

The primary push/pull workflow is **`dn sync`** (implemented in `cli/sync.ts`).

```bash
dn sync        # after `make configure`, if `dn` is on PATH
```

`dn sync` is a **trunk-landing** command, not a pull-request workflow. It
rebases the current stack onto remote trunk and publishes that HEAD to trunk.
Other local branches and bookmarks are left alone. To share a feature branch
without landing it, use the VCS directly.

The workflow auto-detects Sapling first, then Git. Both paths run:

1. Optional **`sync.preflight`** argv lists from `dn.json` (this repository:
   `make lint` then `make tests`). Repositories without the block run no quality
   gate. Pass **`--skip-preflight`** to skip it.
2. Rebase remote **trunk** under your local commits. Trunk is `sync.trunk` when
   set, otherwise the Git remote HEAD, otherwise local `main`.
3. Publish local commits directly to remote trunk, skipping the push when no
   local commits remain.

The Sapling path uses **`sl pull --rebase -d <trunk>`**, followed by conditional
**`sl restack`** when orphaned draft descendants exist (revset
**`children(obsolete()) - obsolete()`**). It runs **`sl push --to <trunk>`**
only when **`draft() & ancestors(.) & descendants(<trunk>)`** matches.

The Git path selects the remote tracked by local trunk, falling back to
**`origin`**. It fetches trunk, rebases onto **`FETCH_HEAD`**, and runs
**`git push <remote> HEAD:<trunk>`** only when **`FETCH_HEAD..HEAD`** contains
commits. Git has no restack step because rebase performs the applicable history
rewrite.

Use **`dn sync`** when you sit down (to pull latest) and before you get up (to
push your work). This repository configures `sync.preflight` to run `make lint`
and `make tests` before syncing.

For anonymous Sapling feature branches:

- `sl goto <rev>` to switch to the branch tip
- `sl rebase -s <tip> -d main` when ready to land
- [`sl push --to <remote-branch>`](https://sapling-scm.com/docs/commands/push)
  to share without landing

---

## Agent Expectations

- Run lint/typecheck before finalizing changes.
- Add or update tests for behavior changes.
- Keep diffs minimal. Do not introduce new tools or frameworks without
  discussion.
- Do not commit secrets or generated artifacts.
- Do not reformat unrelated files.
- When in doubt, match surrounding code style and choose the simplest solution.
- For installing this checkout’s `dn` binary and recording terminal proof with
  asciinema, use the **local-dn** skill (`.cursor/skills/local-dn/`). Smoke
  recordings and GitHub-issue CLI proof:
  [visual.md](.cursor/skills/local-dn/visual.md). Do not use the browser, frozen
  `demo/` casts, or `make test` as a stand-in. Example Cursor prompts:
  [local-dn skill](.cursor/skills/local-dn/SKILL.md).

---
