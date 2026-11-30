# Changelog

All notable changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This project uses semantic versioning.

## [Unreleased]

### Breaking

- Exit code 2, and the Action's `winner` output of `baseline`, now come only from a task-success or assertion-adherence difference. A gate that relied on a duration-based `baseline` verdict now sees a tie and exit 0. To gate on timing, read `variants[].summary.medianDurationMs` from `report.json` and apply your own threshold.
- Unknown keys are now errors in every configuration object: `agent` and variant agents, tasks, `mock`, each assertion (only the fields its type reads, plus `type` and `label`), `setup`, and `environment`. A configuration with a misspelled or leftover key that used to run now stops with, for example, `Unknown property tasks[0].asertions (did you mean assertions?).` Fix or remove the key the message names. The JSON schema rejects the same keys.
- In GitHub Actions, a run now stops before any agent starts when the repository's Git configuration holds an HTTP authorization header, which is what `actions/checkout` stores unless `persist-credentials: false` is set. Every trial worktree inherits that configuration, so every agent could read the job token. Add `persist-credentials: false` to the `actions/checkout` step; ContextTest needs no Git credentials. Outside Actions the same configuration produces a `credentials` warning instead.
- Unknown flags, misspelled flags, and unexpected positional arguments are now errors (`Unknown option --atempts (did you mean --attempts?).`); they used to be ignored, so `run --atempts 5` ran with the default. Boolean flags (`--json`, `--keep-worktrees`, `--dry-run`, `--force`) no longer take the next argument as their value and accept only `=true` or `=false` inline; `--keep-worktrees=false` now means false. Remove or correct the flag the message names.
- `environment.set` values are redacted from reports only when their names look secret; other configured values now appear in stored output. Give a configured credential a secret-looking name (for example `DEPLOY_TOKEN`) or pass it through `environment.allow`, which is always redacted.
- A rename now counts as two changed files (the old path and the new one) and its lines as deleted and added, whether or not the agent staged or committed it. Raise `maxChangedFiles` or `maxDiffLines` limits if tasks legitimately rename files.
- `aggregate` without `--out` writes under the repository root's `.contexttest/aggregates`, not the current directory's. Pass `--out` to choose a directory.
- `run` and `ablate` refuse a `--report-dir` that holds an interrupted run that was never resumed (it contains `resume.json`), instead of mixing a new run's trials into its journal. Resume that run, or choose another directory.
- The terminal report's rows changed (`Task success` shows counts, a `BY TASK` table appears for several tasks). Scripts should read `--json` or `report.json`, whose existing fields are unchanged.

### Added

- The terminal report and the Action's job summary show task success as a count and a percentage (`8/20 (40%)`), and, when an experiment has more than one task, a per-task table with each task's counts, leader, and exact p-value, as the HTML report already did.
- Progress lines name the first failed check of a failing trial (`FAIL  value.txt does not contain the expected text.`).
- The terminal honours `NO_COLOR`, `FORCE_COLOR`, and `TERM=dumb` before deciding from whether output is a terminal.
- `-h` and `-V` (also `-v`), `contexttest <command> --help` and `contexttest help <command>` with each command's usage, purpose, and the exit codes; unknown commands suggest the closest one.
- Each trial snapshots the state its worktree shares with the main repository (refs, including branches, tags, and the stash; local configuration; hook files; the main checkout) before and after the agent runs. Changes are recorded on the trial as `sharedStateChanges`, listed in its HTML trial card, and summarized in a `shared-state` report warning. Descriptions name keys and paths, never configuration values.
- `contexttest doctor` checks that every assertion command's executable can be found.
- `contexttest run`, `ablate`, the Action, and `doctor` warn when a task has no assertions, since only the agent's exit code then decides pass or fail.
- `npm run smoke:install` also installs the packed tarball globally into a temporary prefix and runs it through `npx --package`, the two ways to get a `contexttest` command while the package is not on npm, and checks that each prints the package version.
- A documentation test requires every fenced `text` block that quotes ContextTest output, in the README, `docs/`, and the example READMEs, to be lines the reporter prints for a committed example report.
- `test/action.test.mjs` runs the Action entry point with runner-style inputs; the CI Action job now fails unless the reports land in `report-dir` and the uploaded artifact has files.
- `schema/report.schema.json` (JSON Schema draft 2020-12) describes `report.json` for all three report kinds, at `schemaVersion` 1, including reports from 0.2.x without `kind`. It is open to fields added within a schema version, as the report documentation promises. Tests validate every committed example report, a preserved 0.2.0 report, and reports produced in the test suite (Claude Code usage, delivery checks, warnings, committed work, shared-state changes, signals, resumed runs) against it, and require every field those reports carry to be declared.
- `contexttest run --resume <run-id>` and `contexttest ablate --resume <run-id>` finish a run that was interrupted, or stopped by an infrastructure failure after some trials were scored, without paying for finished trials again. The interrupt message ends with the exact command. Resuming restores the attempts, seed, task, and ablation options the run started with (flags that would change them are refused), and refuses when the configuration digest, an instruction file, an agent's `--version` output, or the ContextTest version changed. Every (task, attempt) pair whose arms all finished is kept; a half-finished pair runs again in full, so both arms of every pair run side by side. The report records the number of kept trials as `experiment.resumedTrials`, and its terminal header and HTML footer say the run was resumed. While a run is in progress its report directory holds `resume.json` beside `trials.jsonl`; both are removed when the report is written.

### Changed

- `contexttest init` writes `"isolate": true` into the starter agent, so the experimenter's own Codex configuration stays out of trials and `doctor` no longer warns about the configuration `init` just wrote.
- The release workflow runs only for `vX.Y.Z` tags (the moving `v0` tag started a release run), refuses a tag that does not match `package.json`, runs the smoke test, and creates the GitHub Release itself with the CHANGELOG section, install commands, the packed archive, and its SHA-256 digest; its header comment claimed it did this before it did. npm publishing, still gated on `PUBLISH_TO_NPM`, uses `--provenance`.
- Workflows pin each third-party action to a commit SHA with its version in a comment (Dependabot keeps both current), and CI cancels a superseded run on the same pull request.
- The Action runs on the `node24` runtime; GitHub deprecated `node20` for JavaScript actions.
- `environment.set` values whose names do not look secret (no `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `PRIVATE_KEY`, or `AUTH`, in any case) are no longer redacted from reports. Name a configured credential accordingly, or pass it through `environment.allow`, which is always redacted.
- A rename counts as the old path removed and the new path added, in changed files and in diff lines, whether the agent left it unstaged, staged it, or committed it. A staged rename used to count once, and its old path was invisible to `forbiddenPaths` and `allowedPaths`.

### Fixed

- Duration no longer decides a verdict. Arms with equal task success and adherence were ranked by median duration (a 15% difference was enough), so identical arms, or two agents that both crashed or were killed, could name a winner and exit 2 from timing noise. Such arms are now tied, and duration stays in the report as a measurement. When no trial passed in either arm, the verdict says so.
- A task whose ref names a branch (`baseRef` defaults to `HEAD`) was resolved again for every trial, so a commit made while a long run was in progress changed the code later trials started from, while the report recorded the commit of the first. Each task's ref is now resolved once, before the first trial, and every trial starts from that commit.
- An agent that committed its work showed 0 changed files and 0 diff lines and passed every scope assertion, including `forbiddenPaths`, because changes were measured against the moving `HEAD`. Changes are now measured from the trial's baseline commit to the final working tree, and the trial records `headMoved: true` (shown in the HTML trial card) when the agent committed, reset, or checked out.
- Diff lines were undercounted for untracked files whose names contain non-ASCII characters or spaces Git quotes. File lists are now read NUL-separated, so every name is used exactly as it is on disk.
- A difference of exactly 10 percentage points in task success, or 5 in assertion adherence, could fall just short of the threshold in floating point (15/20 − 13/20 is 0.09999999999999998), so it was reported as a tie or decided on the wrong basis. Thresholds now compare with a small tolerance, in experiments, aggregates, per-task rows, and ablation readings.
- "Median duration" included the time assertion commands took, although the report documentation says it measures the agent alone; a 2.5-second test command turned an 80 ms agent into a 2.6 s trial. `durationMs` now stops when the agent exits; reports from earlier versions include assertion time, and `aggregate` already warns when it pools runs from different ContextTest versions.
- The GitHub Action ignored its `report-dir` input on real runners and wrote `report.json` and `report.html` into the workspace root, replacing any files of those names there, while an upload step for `report-dir` found nothing. The runner exports the input as `INPUT_REPORT-DIR`, hyphen kept, and the Action read only `INPUT_REPORT_DIR`. Both spellings are now read, and an empty value means the default report directory.
- The README's first output block was not what the tool prints (other column names, `0 / 3` instead of `0%`, three missing rows, `WITH LEADS`), and the aggregation example quoted version `0.3.1` for runs that record `0.3.2`. Both now quote the reporter's output for the committed reports.
- Misspelled keys were accepted silently in agents, tasks, assertions, `setup`, and `environment`, so a typo could change the experiment without any message: `asertions` removed every check, `isloate` left the experimenter's agent setup in every trial, and a variant agent with `modle` produced a report saying only the agent differed while both arms ran the same command. Each is now an error with a suggestion when a known key is close.
- An assertion command that could not start (not installed, not on `PATH`) was scored as a failed check in both arms, a 0% vs 0% experiment that looked like agent failure. It now invalidates the experiment, and the message says the failure happened after the agent ran, while ContextTest was checking its work, instead of claiming the agent never ran. A `fileContains` path that is a directory fails that assertion with "is not a regular file" instead of invalidating the run.
- An interrupt (Ctrl-C, SIGTERM, a cancelled CI job) left the running agent and its children alive, because they run in their own process group, left the trial worktrees registered, left an empty report directory, and discarded every finished trial. `run`, `ablate`, and the Action now stop every agent, setup, and assertion process group (SIGTERM, then SIGKILL after two seconds), start no new trial, remove the worktrees (unless `--keep-worktrees`), and exit 130 (143 for SIGTERM). Each scored trial is appended to `trials.jsonl` in the report directory as it finishes, so an interrupted run keeps them; the file is removed once the report is written. A second signal exits at once.
- `contexttest doctor` ran a custom (`provider: "command"`) agent with `--version` and the full parent environment, including variables `environment.inherit: false` keeps from trials, although custom commands are documented as never probed. Doctor now only locates a custom agent; Codex and Claude Code are probed with the environment a trial would give them. A known agent whose `--version` fails is now a failed check (`×`), not a `✓` showing its path.
- With `GIT_DIR` or `GIT_INDEX_FILE` in the environment, as inside a Git hook, ContextTest committed its trial baseline (`contexttest: establish trial baseline`, adding the candidate `AGENTS.md`) onto the user's current branch, or staged it in the user's index. Every Git call ContextTest makes, and every inherited agent, setup, and assertion environment, now drops the variables that select a repository, work tree, index, or object store (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_COMMON_DIR`, and related ones). A value set explicitly in `environment.set` still applies.
- In GitHub Actions the checkout token reached every trial agent and was stored unredacted in `report.json`: `actions/checkout` writes an `includeIf` entry that gives every worktree an `http.<url>.extraheader` of `AUTHORIZATION: basic <token>`, and that form matched no redaction pattern. Authorization header values (`basic`, `bearer`, `token`) are now redacted wherever output is redacted, runs in Actions refuse such configuration (see Breaking), `doctor` reports it, and the README Action example, `SECURITY.md`, and this repository's workflows check out with `persist-credentials: false`.
- Every `environment.set` value of six or more characters was treated as a secret and redacted from agent output before assertions ran, so a correct `stdoutContains` failed: an agent printing `mode=unicode` with `PROBE_MODE=unicode` configured was stored as `mode=[REDACTED]` and failed in both arms. Configured values are now redacted only when their names look secret, and output assertions read the agent's output before redaction; stored output is redacted as before.
- A report directory that exists but cannot be written was discovered only after every trial had run, and every result was lost. `run` and `ablate` now write and remove a probe file in the report directory before any agent starts, and stop with "No trial was run" if that fails. Run directories left empty by an early failure are removed.
- `npm run smoke:install` installed into the nearest ancestor project when the system temporary directory was inside one, adding a dependency and a lock file to that project's `package.json`, and then failed with a stack trace. The consumer directory now has its own `package.json`, the install names it with `--prefix`, and the script fails if any `package.json` or `package-lock.json` above its temporary directory changed. CI runs it once from inside an unrelated project.
- A clone made with `core.autocrlf=true` (the Git for Windows default) checked out the example reports, instruction files, and documentation with CRLF line endings, so five byte-for-byte documentation tests failed and the example instruction digests changed. A `.gitattributes` file now checks out every text file with LF line endings on every platform; such a clone passes the whole suite.
- Configuration and report files saved with a UTF-8 byte-order mark, as Windows editors and PowerShell write them, were rejected with an invisible character in the message. The mark is now ignored.
- File mistakes printed raw Node error codes (`EISDIR`, `ENOENT`, `EACCES`). A directory passed as `--config`, a missing report, or a directory passed as `report --output` now gets a sentence that says what to pass; a prompt too long for a command line names `E2BIG` as the cause instead of suggesting the agent is not installed; an `instructionFile` inside `.git` is rejected during validation.
- Agents that timed out or were killed by a signal were reported as `Agent exited with code 1.`, and the trial did not record the signal. The exit-status check now says `Agent timed out and was stopped after 1.8s.` or `Agent was killed by SIGKILL.`, and the trial records `signal`.
- The committed example reports contained output no code produced: `scripts/update-demo-output.mjs` replaced the calculator candidate's real output (`Applied repository instructions.`) with an invented sentence, replaced test output with a summary, gave the arm without instructions a longer normalized duration (314 ms against 294 ms, painted as a win for the other arm), and dated the examples 2026-07-24 although they record version 0.3.2. The script now keeps agent and test output, normalizing only paths, Node-internal stack locations, the Node version, and timings; gives every arm the same durations; and uses a visibly synthetic date (1970-01-01). The quoted demo output in the README and `docs/REPORTS.md` changed accordingly.
- HTML reports: trial cards said "1 files"; the comparison table coloured the lower duration, changed files, diff lines, input tokens, and cost green whenever the arms differed at all, presenting noise as a result (only task success and assertion adherence are coloured now); section headings collided with their notes at phone widths; and NUL and ESC bytes from agent output reached the HTML raw (control characters now appear as visible symbols such as ␀ and ␛).
- A first run met three separate failures before a useful message: `init` said nothing about needing a Git repository with a commit, `doctor` said only `cannot resolve HEAD`, and `run` printed `git rev-parse --verify HEAD^{commit} failed: fatal: Needed a single revision`. `init` now says when the directory is not a repository or has no commits, an unresolvable ref says when the repository has no commits yet, and `init`'s next step tells you to run `doctor` and `run --attempts 1` the same way you ran `init` (the old `contexttest run` hint failed for anyone using `npx`). `run` and `ablate` warn when the working tree has uncommitted changes, which trials never see.
- `doctor` padded check names to 16 characters, so longer names (`variant:candidate`, `ref:<task>`, a custom agent path) pushed their details out of line. The column now fits the longest name.
- The Action accepted `seed: 0x10` as 16 (and parsed inputs with `Number`, unlike the CLI), and printed nothing to the job log while trials ran. Its `attempts` and `seed` inputs now take decimal integers only, and the job log shows a progress line per trial and the terminal report.
- An agent that deleted its worktree's `.git` file made ContextTest measure the enclosing repository and report its files as the agent's changes; an agent that deleted its whole worktree invalidated the experiment with "failed before the agent could run… spawn git ENOENT". Both now fail that trial with a `worktreeIntact` check that says what happened.
- On Node 20.11.0, the oldest version `package.json` supports, ten delivery tests failed: their fake Claude Code was an extensionless ES module, which needs module-syntax detection that Node 20.11 lacks. The fake is now a `.mjs` file, and CI tests 20.11.0 alongside the latest 20, 22, and 24.
- `contexttest report` rendered whatever a report file contained: a partial report crashed with `undefined is not iterable`, and an edited summary was re-rendered as fact. It now refuses an incomplete or damaged report with the broken fields named, and warns when stored summaries or paired counts disagree with the stored trials. `aggregate` refuses trial records with impossible values, such as a score outside 0 to 1 (which produced an adherence of 183%) or a negative duration.
- The configuration schema did not compile under strict JSON Schema validators (Ajv 8 with `strict: true`), although this changelog said it did: `required` named properties its subschema did not declare, `environment.set` used a union `type`, and command arrays were open `prefixItems` tuples. It now compiles strictly (checked with Ajv 8.20.0), command arrays share one `commandArray` definition, and a test enforces those strict-mode rules. A test now also probes the schema and the runtime validator with the same configurations and requires them to agree except on the rules only the runtime can check, which ROADMAP.md lists.
- The JSON schema accepted values the runtime rejects: empty `baseRef`, `ref`, `model`, and `executable`, malformed environment variable names, and a `command` agent without a `command`. It now states those rules too, and ROADMAP.md says precisely which checks only the runtime can make.
- `aggregate` wrote its default output under `.contexttest/aggregates` in the current directory, so running it from a subdirectory scattered state directories, and `--out .` silently replaced an unrelated `report.json` there. The default now lives at the repository root (or the current directory outside a repository), and an existing `report.json` or `report.html` that is not a ContextTest report is never replaced.
## [0.3.2] — 2026-11-24

### Fixed

- Preserve equals signs in inline CLI values such as `--config=case=v2.json`.
- Treat Claude Code provider refusals with zero model usage and zero API time as infrastructure failures, even when the CLI counts a turn. Affected experiments exit without a verdict or report, and pooling rejects older reports that still contain these failures.
- Recognize Codex authentication and quota refusals when its complete event stream ends before any model work. The same check applies when pooling historical evidence.
- Parse Markdown heading markers in bounded passes during ablation, including empty headings with closing hashes.
- Run the clean installation and CLI smoke test on every supported Node CI version.
- Reject duplicated, mismatched, missing, or invalid trial identities before aggregation, so every pooled observation belongs to exactly one complete pair.
- Refuse symlinked aggregate artifact files before writing either output, including custom output directories.

## [0.3.1] — 2026-10-06

### Fixed

- Close a channel between trials: Claude Code keys auto-memory by repository, and every trial worktree belongs to the same repository, so all trials shared one memory directory. Isolated Claude Code trials now run with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, added after the configured environment so it holds with `environment.inherit` true or false, and recorded in each variant's `invocation.env`
- `contexttest doctor` names the shared auto-memory directory when a Claude Code experiment is not isolated, and lists the isolation variable when it is
- `environment.set` was ignored when `environment.inherit` was `true`, so agents, setup, and assertion commands silently ran without the configured values. They now apply on top of the inherited environment, before `deny` and before isolation variables, with the same redaction as without inheritance

## [0.3.0] — 2026-10-06

### Added

- `contexttest ablate`: each instruction section's marginal effect against one shared full-file arm, with a printed run budget, `--dry-run`, `--sections`, `--level`, and Holm-adjusted evidence labels
- `contexttest aggregate`: pooled paired statistics across compatible experiment reports, with pairs kept inside their own run, a per-run breakdown, and a heterogeneity summary
- Per-variant `agent` overrides for comparing providers or models on the same instructions, and verdicts that state whether the instructions, the agent, both, or neither differed
- Passive treatment-delivery check from token usage; doubtful delivery withholds every confident evidence label and adds a prominent warning
- `agent.isolate`, keeping user-level plugins, hooks, settings, and MCP servers out of Claude Code and Codex trials
- Seeded randomized task order through `trials.seed`, `--seed`, or the Action's `seed` input
- Report `kind`, plus per-variant agent, instruction size and digest, delivery method, invocation, and agent CLI version
- `contexttest report` for every report kind, including reports written before 0.3.0
- Doctor checks for instruction delivery, base-ref `CLAUDE.md` files, and isolation
- Deterministic ablation and aggregation examples with committed golden output, `npm run demo:ablate`, `npm run demo:aggregate`, and clean-install smoke steps

### Fixed

- Deliver `AGENTS.md` treatments to Claude Code, which reads `CLAUDE.md`: every Claude Code arm now gets the same `CLAUDE.md` import, and the arm without instructions gets an empty `AGENTS.md` so the import never dangles (recorded as `emptyTargetForDisabledArm`), both excluded from agent metrics. Earlier Claude Code experiments with the default instruction file compared identical arms
- Invalidate experiments whose agent never started—an unrecognized Claude model, a Claude Code exit before its first turn, or a missing executable—instead of scoring them as agent failures
- Parse Claude Code usage when diagnostics precede the JSON result, and count cache reads and writes toward total input
- Reject unknown variant and trial keys, so a misspelled override cannot silently produce an A/A comparison
- Stop `--attempts` from crashing on a configuration without `trials`, and reject value flags given without a value instead of treating them as `1`

## [0.2.0] - 2026-07-24

### Added

- Per-trial setup commands recorded outside agent-change metrics
- Exact paired pass/fail analysis, task-level breakdowns, and reproducibility metadata
- Deep doctor checks for Git state, refs, variant files, and required executables
- Clean-tarball installation smoke test in CI
- Architecture, use-case, experiment-design, and report-reading guides
- Tested, portable JSON and HTML outputs for the deterministic demonstration

### Fixed

- Reject invalid overrides, duplicate names, slug collisions, unsafe paths, and malformed assertions before agent execution
- Parse staged renames correctly and stop counting phantom lines in untracked or binary files
- Record handled subprocess timeouts truthfully
- Terminate timed-out subprocess groups and reject symlink traversal in state, instruction, and file-assertion paths
- Redact assertion-command diagnostics and avoid echoing sensitive command arguments
- Escape GitHub Action outputs and workflow-command errors safely
- Prevent report output from being placed inside temporary worktree storage
- Serialize Git worktree registry mutations while keeping agent trials concurrent

## [0.1.0] - 2026-07-24

### Added

- Provider-neutral experiment engine with Codex and Claude Code adapters
- Detached Git worktree isolation and per-variant baselines
- Alternating paired-trial order to reduce time-order bias
- Eleven deterministic assertion types
- Repeated-trial summaries and Wilson pass-rate intervals
- Standalone HTML and machine-readable JSON reports
- GitHub Action, doctor command, JSON schema, deterministic demo, and security policy
