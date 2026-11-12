# For agents working in this repo

This is ruttybob's personal fork of KKKKhazix/agent-autoloop, run by one person — the owner. Agent sessions do the engineering; everything below assumes a single maintainer (strategy: [docs/adr/0001-hybrid-fork-strategy.md](docs/adr/0001-hybrid-fork-strategy.md)).

First read [docs/protocol.md](docs/protocol.md) (stays Chinese) and the [architecture diagram](docs/architecture.en.svg): they describe the finished system.

## Upstream and configured surface

Keep merging upstream; never hard-fork. Plugins we don't use (`claude`, `codex`, `zcode`, `feishu`) stay in the repo, dormant: `loadPlugin` (host/plugins.ts) imports a plugin only when config names it, so never name them in config or rules, and never delete files or rewrite strings in place — that is what keeps merges clean. On an upstream merge conflict in AGENTS.md, **ours wins**: keep this file, take upstream's code.

Our config names only this surface:

- **Agents**: `acp`, `command`, `dsh`, plus our own `pi` adapter (the owner's daily harness).
- **Channels**: `desktop`, `webhook`, plus our own `telegram` channel.
- **Sources**: `github`, `gitlab`.
- **Delivery pipeline: ON.** PRs to `main` get an agent review before merge; the reviewer is drawn from the configured agent set, never pinned to one tool.
- **UI language**: English via `lang: "en"`; strings come from upstream `i18n/en` merges, never hardcoded over the i18n layer. [README.en.md](README.en.md) is the docs entry point.

## Principles

- **The kernel only receives, only dispatches, only records.** `kernel/` never connects out on its own and knows no product names. `tests/purity.test.ts` guards this, and that host, protocol and worker don't know specific products either. New products and new connection types are plugins outside.
- **No UI.** The hub has only openings: event plugins, the worker, channels, the owner. Dashboards are other people's clients built on those openings; they don't enter this repo. The only pages are card links: a script-less form for channels that can only send text.
- **The protocol is the product.** Changing the protocol changes every plugin's contract: first check [docs/protocol.md](docs/protocol.md) against existing behavior tests, and state compatibility clearly when it changes.
- **Text is data; rules are instructions.** Wording inside events never enters prompts, and cannot influence who gets the event, in which directory, with what access.
- **A round doesn't wait.** If a person is needed, end the round. Never add anything that makes an agent block and wait.
- **No runtime dependencies.** Node 24 built-ins suffice; `package.json` carries no `dependencies`.
- Write only the code needed now. Locks, retries and fallbacks need a real incident or an interface document as justification.

## How to change

- Tests come before implementation; each test file opens with the failure mode it guards. A bug fix starts with a failing test that reproduces it. One behavior per test: no separate tests for corner cases, no tests that restate the implementation.
- `npm test`, `npm run typecheck` and `npm run format:check` must pass. When `kernel/`, `protocol/` and `sim/` are untouched, `npm run test:quick` skips simulation and exhaustive enumeration and runs everything else.
- Merging to `main` requires `check` green on Ubuntu, macOS and Windows, each checked on the PR's final commit.
- CI is scoped by `scripts/ci-scope.sh` from changed paths: docs-only PRs skip everything; other code PRs skip simulation and exhaustive; PRs touching `kernel/`, `protocol/` or the simulation itself also run the 20k-step simulation (`npm run test:sim`); only PRs changing `tests/simulation.test.ts` or `sim/enumerate.ts` run the full checks — nothing else reaches them. After merge, quick tests and the install smoke re-run; a running run is not cancelled by later pushes, and a queued run is replaced by the newer one, which covers all earlier commits. The `nightly` workflow runs daily: 200k-step simulation, exhaustive, kill and mutation, plus quick tests and install smoke on the latest Node; PRs touching `sim/` or the workflow itself run only kill and mutation. When a test starts reading a document, update this script in the same change.
- `npm test` runs the fixed-seed 200k-step simulation and bounded exhaustive; changes touching the log, expiry tables or concurrency also run `npm run test:nightly`. Mutation testing must first prove the original tests actually execute and pass; syntax errors don't count as detection. Any survivor is a failure.
- Upgrades write no data migrations. The fact log is the only authoritative state; projections and indexes persist in the same transaction, are reused on normal startup, and are rebuilt entry by entry from the log when the format fingerprint changes. Query-view columns live in `host/state.ts` and rebuild on every startup — no per-version migration files.
- User-facing strings go through the i18n layer (config `lang: "en"`); never hardcode text into logic. Code comments are English and state only what the code can't show.

## Batches

Work in batches: define the batch's list when it starts, and park mid-batch discoveries into the next one. A batch is done when `main`'s checks pass, the related issues' states are correct, and worktrees and temp branches are cleaned up.

## Releases

Routine changes ship at most one version a day; crash, data-loss, security and can't-install fixes ship any time. Versioning rules: [protocol](docs/protocol.md#版本与兼容). Version numbers live only on tags, never in files. Pick a commit whose `main` checks passed, run the nightly on it (`gh workflow run nightly.yml --ref main -f commit=<full sha>` — the 200k-step simulation and exhaustive are inside), then tag it with a clear changelog. Published tags never move and never get deleted.

## Review

The delivery pipeline is the reviewer of record: it reviews PRs to `main` before merge, with the reviewer drawn from the configured agent set. For changes to `kernel/`, `worker/`, `protocol/` or `host/`, prefer a review by an agent that didn't write the code, given only the code, not the author's conclusions; it answers three questions: who else calls the changed functions; does the external-program integration have a real run record; does the same problem exist elsewhere. Record the real-machine environment, steps and results for changes to install, background service or external-program integrations.

Fix only must-fix findings: something real users will likely hit, or something on the list below. Problems needing several rare conditions together get recorded and fixed when someone actually hits them — a synthetic reproduction is not an incident and is no basis for a fallback. Audits review only features someone actually uses, and deliver the checklist first — never a default fix-everything batch.

These count as errors:

- Getting in with no key or the wrong kind of key; one source sending events under another source's name; one round's token touching another round; a channel answer accepted without checking the answerer and the original message.
- Someone else's wording from an event entering a prompt, or influencing which agent gets the event, in which directory, with what access.
- The same event recorded or dispatched twice; a group running more rounds than allowed at once; failed work being lost, instantly redispatched, or not merged with newer events about the same matter.
- An answer failing to wake the matter that asked, or one card's answer counted twice; an answer and a close-out both changing the same card.
- A wrong receipt causing business to redo work.
- The worker losing a finished result, treating a running round as finished, redoing a session-resumed round that dropped in a fresh session, or leaving child processes behind on stop.
- Outbound requests, product names or UI appearing inside the kernel.
- The card page rendering someone else's text as markup, or counting a link open as an answer.
- Old plugins, rules or configs that can't run unchanged, in a version that isn't the first (see [protocol](docs/protocol.md#版本与兼容)).

## Kernel boundary

`decide(view, input, now, environment)` produces only facts; judgment and commit happen in the same transaction, views are read by index, and judgment keeps only this round's changes; `evolve` holds the exclusive write to the persisted projection, `commit` the exclusive append to the log. The kernel never reads the clock, draws random numbers, or reads environment or files. The one exception is the locale lookup `t()` from `host/i18n`: a pure dictionary lookup whose dictionary is loaded once at startup, so calling it is not reading the clock, randomness, environment or files itself. Time, rule changes, the master key and requests come in from the shell; `host/http.ts` only converts Node requests into `Request`. Views can be rebuilt from the log at any time — business data is never modified bypassing the log. Rule versions, answers and receipts are all readable via `why` and `/v1/stream`.

## Plugin and delivery boundaries

- Built-in and third-party plugins are uniformly `plugins/<name>/{agent,channel,source}.ts`, with the install directory taking priority; the kernel doesn't import plugins. The CLI lives in `cli/`, the worker in `worker/`; never add a second discovery path.
- External events carry data only. Agent, directory, access, delivery repo and review command come from trusted rules and the project's `main`. Receipt events inherit hops; beyond 8 they are recorded but not dispatched further.
- The delivery process never checks out or runs the PR's code, tests, config or hooks; it only turns bare Git objects into a text snapshot. The review agent ignores user config and memory and works in a read-only snapshot sandbox.
- Queue, concurrency and redispatch belong to the hub. The delivery plugin decides what this round does from the forge's state and hands off to the hub; the re-check records delivery retry counts; emergency single runs reuse the same flow.
- `ops/delivery.json`, the four delivery labels and the `delivery` status stay conventions; review status, review command and per-agent reviewers are configurable. The Ship decision lives in this repo's Action; depended-on GitHub Actions are pinned to full SHAs.
- Incident logic, kept only for things real runs or real users hit: settings come only from `main`; only the branch's own changes get reviewed; conflict resolutions are preserved; draft checks don't pass; a new commit or `main` change blocks the merge; the auto-merge confirm closes; a lost merge response is read back; Ship success is verified together with a healthy version; later doc commits don't mask unreleased code; completed deliveries aren't regressed by later releases.
- Other delivery conventions have no incident basis — change them directly when needed: the found-commit isn't re-reviewed; octopus merges with invisible content don't pass; review-only PRs aren't merged over a label-clearing failure; a changed target branch blocks the merge; source declaration uses the commit status `delivery-agent/<PR number>`. A shared policy may name several reviewers per agent; each round registers only after all of them finish.
- When changing a convention, check code, protocol, examples, both READMEs, INSTALL, SKILL, SECURITY and the architecture diagram together. Search for old paths, old names, old counts and old capability limits. Designs go straight into the protocol and the maintenance conventions.

## Verification scope

Existing tests are the behavioral spec; never bend expectations to fit an implementation. When to run simulation, exhaustive, kill and mutation locally is defined under "How to change"; don't grow the verification framework. Performance is recorded, never gated: no threshold, no release gate, no second kernel kept for simulation speed. Measure by the README's and protocol's methodology: idle memory separate from thousand-connection memory, and persisted writes never swapped for batch commits. No tests that guard numbers (line counts, memory, checklist lengths): boundaries get boundary tests, and growth goes into the report for a human to judge.

Real-machine scripts: `scripts/real-agents.ts`, `scripts/real-protocols.ts`, `scripts/delivery-e2e.ts`. The real delivery script requires `owner/name --run` and creates and deletes the named private test repo; run it only when the owner explicitly asks. All other tests use a temp `AGENT_AUTOLOOP_HOME` and random ports. Dormant channels (e.g. feishu) use fake CLIs; never open a second event listener on an already-live app. Channels are tested against local fake HTTP servers — no real messages go out.

When preparing acceptance locally with `init --no-service`, remove `desktop` from the temp `config.json` and `rules.json` `channels` before starting `up`. Keep `desktop` only when accepting the desktop channel itself, and put a fake command at the front of `PATH` to receive notifications. When the hub starts in the background, record its PID, and on normal exit, failure or interruption wait for that process to leave before deleting temp dirs.

`scripts/install-smoke.sh` walks install through uninstall in a temp HOME, installing the committed code; CI runs it on Ubuntu and macOS. Windows uses `scripts/install-smoke-windows.ts`, and shared behavior plus native process checks use `npm run test:windows`. Unix shell, Homebrew and service simulation stay verified on Unix; Windows native install, notifications and process trees are covered by the dedicated tests. The login service is verified in a real desktop session; CI registers no user tasks.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues; every operation goes through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles with the default names: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.
