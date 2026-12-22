# Riaklo Sheets

Riaklo Sheets is the spreadsheet app of the Riaklo suite (sheets.riaklo.com). `web/` is the SvelteKit app that runs as the public web Worker; `workers/api/` is the private Rust sheet API Worker it reaches through a service binding; `crates/formulas/` holds formula parsing, evaluation and CSV import and export; `workers/reliability/` is the scheduled uptime watch. Accounts, billing, entitlements and the shared web shell come from TogetherWeOwn/riaklo, pinned by tag or commit (Rust) and commit (web).

## Production facts

- **Deploy path:** every merge to `main` deploys production with no approval, staging or schedule in front of it; `workflow_dispatch` redeploys `main`. [`.github/workflows/deploy-production.yml:63`] `github.ref == 'refs/heads/main'`
- **One deploy at a time:** a running deploy is never cancelled and a newer merge waits behind it. [`.github/workflows/deploy-production.yml:70`] `cancel-in-progress: false`
- **Deadline:** a deploy that runs past 15 minutes fails. [`.github/workflows/deploy-production.yml:65`] `timeout-minutes: 15`
- **Dormant until cleared:** the deploy refuses to ship unless both launch flags are `true`, so while production is dormant every merge's deploy fails at this check. [`.github/scripts/deploy_sheets.py:184`] `os.environ.get("SHEETS_PRODUCTION_LIVE") != "true"`
- **Live marker:** a successful deploy posts the `deploy / production` commit status, and release tags only label commits that carry it. [`.github/scripts/check-nightly-release.cjs:6`] `const DEPLOY_STATUS = "deploy / production";`
- **Migrations:** D1 migrations apply in the deploy, so `Check` fails a PR whose migration is not expand/contract safe. [`.github/workflows/ci.yml:60`] `node .github/scripts/check-migrations.cjs`
- **Previews:** the `preview` label deploys a PR's CI-built bundle to the workers.dev test site `ts-riaklo-sheetspr<N>`; closing the PR or removing the label deletes it, and a day without a push expires it. [`.github/workflows/preview.yml:209`] `--site-key "sheetspr$PR_NUMBER"`

## What makes Riaklo Sheets special?

- Never lose a confirmed save: the D1 head only advances on the expected revision, and a failed write leaves the previous confirmed sheet readable.
- Member data stays private: the API trusts only the web Worker's binding, and test sites use synthetic members only.
- **Fast.** Pages and saves feel instant for members. A slower path needs a measured reason in the PR.
- **Cheap to run.** A cost improvement that is worth doing is done now, even when today's saving is small.
- **Accessible.** WCAG 2.2 AA in light and dark, keyboard first.
- **Measured.** Cloudflare Web Analytics on every page, and a request ID on every error page that the team can look up.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most Riaklo Sheets changes come from AI agents running on a shared machine that also runs other projects' dev servers and agents. Be careful with processes, ports and data that are not yours. Accounts, billing, entitlements and the shell are decided in TogetherWeOwn/riaklo; change them there first, then move the pin here. When you find a problem, fix its cause instead of working around it, and write code the next agent can read and change safely.

## Terminology

Say member for a signed-in Riaklo account holder and operator for staff using operator endpoints.
- Domain terms (sheet, cell, formula, revision, confirmed save, lane, Kofra, core): [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
1. A save writes an immutable Kofra object first and advances the D1 head only when the expected revision matches. Never update a sheet body in place.
2. Production is dormant until the `production` environment sets `SHEETS_PRODUCTION_LIVE=true` and `SHEETS_CORE_PROD_LIVE=true`; until then every deploy stops at that check. Do not switch either on from a branch or a test.
1. Merging to `main` deploys production at once. Ship a D1 migration as add-only first and drop or rename in a later release (`-- contract: <release>`); there is no staging step to catch a bad one. Fix forward, or merge a revert that leaves the storage client alone and passes the [storage checks](docs/operations/production-release.md#never-go-back-to-an-unsigned-storage-client).
1. Never go back to a build whose `kofra-s3` does not sign `cache-control`, such as the `kofra-s3-v0.1.0` tag. With storage on, the deploy stays green while every save and every open of a saved sheet fails. That rules out reverting the pin and promoting an older Worker version. Fix forward, or roll the web and API Workers back together to a checked pair. See [Rollback](docs/operations/production-release.md#rollback).
3. Test sites live on workers.dev with hyphen-free `sheets`-prefixed lane keys and synthetic members only; the hourly sweep deletes them.
4. `REVISION_COMPACTION_ENABLED` and `REVISION_BYTES_ENABLED` stay `false` in the checked-in profiles; `deploy_sheets.py` refuses a bundle that turns them on.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling user-facing work done, walk this list and say which entries applied:

- A new API field lands in `workers/api`, the web Worker that calls it, and the matching D1 migration in `workers/api/migrations/`.
- A new formula function lands in `crates/formulas` with a test, and in the web grid if it changes input.
- A change to suite accounts, billing or the shell lands in TogetherWeOwn/riaklo first, then the pin here moves.
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, and seeding. Agent-specific rules:

- **Ports:** other projects' dev servers share this machine. Check a port is free with `ss -H -ltnp` before you bind it, and never take one another process holds.
- **Process lifecycle:** Start dev servers, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- **Member data:** use synthetic members only. Never sign in to production, call production APIs or copy real member data from a dev session.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `cargo fmt --check`, `cargo clippy -p <crate> --all-targets -- -D warnings`, and `cargo test -p <crate>` for each crate you touched. **Do not run workspace-wide checks** (`cargo clippy --workspace`, `cargo test --workspace`) unless asked—CI owns the full suite.
- Iterate with `cargo test -p <crate> <name>` for one test and `cargo check --locked --target wasm32-unknown-unknown` for the type check.
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md).
- Give user-visible user-facing changes one integrated pass in a real client: `test-app` (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Report the lane, the flows you walked, the request IDs the smoke printed, and anything that looked wrong.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(grid): keep the confirmed cells after a stale save`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `web/`: SvelteKit app and web Worker (`worker.ts`, `wrangler.toml`); tests in `web/tests/`.
- `workers/api/`: private Rust sheet API Worker and its D1 migrations.
- `crates/formulas/`: formula parsing and evaluation, and CSV import and export.
- `workers/reliability/`: scheduled uptime and 5xx watch.
- `scripts/`: release bundle build and deploy.
- `.github/scripts/`: production deploy, preview and test-site sweep tools, and the migration check.

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area | Read first |
| ---- | ---------- |
| Architecture | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md) |
| Testing | [15_testing.md](docs/internals/15_testing.md) |

## Taste

- Complexity belongs in `crates/formulas` and the private API Worker. The web grid renders and edits; it never evaluates differently from the crate.
- Inferred types over annotations. `unwrap()` and `unsafe` are the enemy.
- Use the pstack Comment Sicko exceptions. Make internal constraints clear in the code. Keep legal notices, public API contracts, necessary external constraints, permitted directives and issue or RFC links for constraints the code cannot express.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
