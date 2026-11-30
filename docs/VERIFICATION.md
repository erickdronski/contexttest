# Verification and test map

ContextTest evaluates other systems, so its own evidence path must be inspectable. The repository publishes the unit, integration, security-regression, documentation, packaging, and GitHub Action checks used for release decisions.

## Test layers

| Layer | Public test | What it establishes |
|---|---|---|
| provider contracts | [`test/adapters.test.mjs`](../test/adapters.test.mjs) | Codex/Claude/custom command construction, no bypass flags, isolation flags and the auto-memory variable under inherited and minimal environments, portable invocation records, version capture, usage parsing, output redaction |
| assertion engine | [`test/assertions.test.mjs`](../test/assertions.test.mjs) | every assertion family, unknown-type failure, safe diagnostics, symlink resistance |
| configuration | [`test/config.test.mjs`](../test/config.test.mjs) | starter validity, bounds, duplicates, unsafe paths, provider-specific validation, per-variant agent merge and replacement, unknown variant keys, schema-to-validator key alignment |
| Git/worktrees | [`test/git.test.mjs`](../test/git.test.mjs) | rename and binary metrics, committed work measured against the trial baseline, non-ASCII file names, symlink defenses, serialized registry mutations under parallel trials |
| path globs | [`test/glob.test.mjs`](../test/glob.test.mjs) | `*`, `**`, and `?` path semantics |
| end-to-end engine | [`test/integration.test.mjs`](../test/integration.test.mjs) | real temporary repository, paired worktrees, setup baseline, assertions, artifacts, cleanup, cross-agent comparisons and their treatment wording, seeded schedules that never split a pair |
| interrupts and resuming | [`test/resume.test.mjs`](../test/resume.test.mjs) | an interrupted run and an interrupted ablation resumed to the same trial outcomes, comparison, and effects as uninterrupted runs; only complete pairs kept; trials continue from the recorded commits after the branch moves; refusal when the configuration, an instruction file, or the run kind differs; the attempts and seed restored; a damaged or partly written journal; Ctrl-C through the CLI followed by `run --resume` |
| schemas | [`test/schema.test.mjs`](../test/schema.test.mjs) | both schemas follow strict JSON Schema rules; every committed report and a 0.2.0 report match `schema/report.schema.json` with every field declared; impossible or unrenderable reports are rejected; every complete configuration in the repository and the README is valid for the schema and the runtime; the schema and the runtime validator agree on shared probes and differ only on the runtime-only rules ROADMAP.md lists |
| section splitting | [`test/sections.test.mjs`](../test/sections.test.mjs) | heading levels, preambles, nested and fenced headings, CRLF, byte-exact removal, selection by title or number, ambiguity |
| ablation | [`test/ablation.test.mjs`](../test/ablation.test.mjs) | one shared full arm, per-section effects, Holm adjustment, alternated arm order, worktree cleanup, refusals before any run, symlinked sources, invalidation, no verdicts from duration alone |
| aggregation | [`test/aggregate.test.mjs`](../test/aggregate.test.mjs) | pooled paired statistics, pairs that never cross runs, visible disagreement between runs, refusal of mismatched or repeated runs, warnings for every incomparability, 0.2.0 sources, no overwritten sources, guarded default directory |
| treatment delivery | [`test/delivery.test.mjs`](../test/delivery.test.mjs) | a fake Claude Code that reads only `CLAUDE.md` receives `AGENTS.md` through the bridge in every arm; the arm without instructions gets an empty `AGENTS.md` instead of a dangling import; the bridge and the empty file are excluded from metrics; existing `CLAUDE.md` rules are kept; unrecognized models and missing executables invalidate the experiment; `doctor` warns |
| reporters | [`test/reporter.test.mjs`](../test/reporter.test.mjs) | standalone escaped HTML, terminal verdict, multi-ref task handling, a preserved 0.2.0 report, refusal of unknown kinds and newer schema versions |
| statistics | [`test/stats.test.mjs`](../test/stats.test.mjs) | medians, Wilson intervals, paired exact p-values, pairing keys, verdict rules, evidence labels, and the treatment-delivery check against a measured failure |
| process and secrets | [`test/utils.test.mjs`](../test/utils.test.mjs) | environment minimization, configured values applied with and without inheritance, secret patterns, path containment, timeout truthfulness, a seeded generator pinned so recorded seeds keep reproducing |
| command line | [`test/cli.test.mjs`](../test/cli.test.mjs) | overrides on configs without `trials`, recorded seeds, value flags that refuse to run without a value, unknown flags and stray arguments refused with suggestions, `-h`, `-V` and per-command help, interrupts that stop agents and keep finished trials, an unwritable report directory refused before any agent runs, `ablate --dry-run` budgets that create nothing, `aggregate` artifacts and refusals, `report` for old and new kinds |
| public documentation | [`test/documentation.test.mjs`](../test/documentation.test.mjs) | no broken local links, portable example data, JSON-to-HTML byte equality for every committed example |
| installed package | [`scripts/smoke-install.mjs`](../scripts/smoke-install.mjs) | the packed tarball installs three ways without npm publication (project dependency, `npm install --global`, `npx --package`), each prints the package version, and the project install completes an experiment, an ablation, and an aggregate of two runs; no `package.json` outside the temporary directory changes |
| Action entrypoint | [`test/action.test.mjs`](../test/action.test.mjs) | `src/action.mjs` run with runner-style `INPUT_*` variables (hyphens kept): reports land in `report-dir`, an empty input falls back to the default directory, outputs and the job summary are written |
| GitHub Action | [`.github/workflows/ci.yml`](https://github.com/erickdronski/contexttest/blob/main/.github/workflows/ci.yml) | `action.yml` executes from the repository on a real runner; the job fails unless `report-json` is inside `report-dir` and the uploaded artifact is non-empty |

## Run the same gates locally

```bash
npm ci --ignore-scripts
npm run check
npm run test:coverage
npm run smoke:install
npm run demo
npm run demo:ablate
npm run demo:aggregate
npm audit --audit-level=low
```

`npm run check` runs the zero-dependency syntax/JSON linter and all Node tests. `npm run smoke:install` packs exactly what npm will receive, installs it into a fresh temporary consumer, initializes a Git repository, runs the installed binary, and verifies its outputs.

## Public CI matrix

Every push to `main` and every pull request runs the same check and clean-install smoke test on Node 20.11.0 (the oldest supported) and current Node 20, 22, and 24. A separate job invokes `action.yml` directly against the deterministic fixture and verifies the Action outputs and copied JSON/HTML artifacts.

This catches two different release failures:

- source tests passing while the npm tarball omits a required file;
- the CLI working while the GitHub Action wrapper or output protocol is broken.

## Treatment delivery

A passing suite says nothing if the agent never read the instruction file. ContextTest knows which files Codex and Claude Code load on their own and bridges the gap for Claude Code, which reads `CLAUDE.md` rather than `AGENTS.md`. The bridge was confirmed with a canary rule on Claude Code 2.1.272: the rule placed only in `AGENTS.md` was ignored, the same rule imported through `CLAUDE.md` was followed.

The test suite cannot call a paid agent, so [`test/delivery.test.mjs`](../test/delivery.test.mjs) uses a fake `claude` executable that loads memory the way Claude Code does—`CLAUDE.md` plus `@imports`, never `AGENTS.md`. It establishes that:

- the candidate's instructions reach that agent, and the arm without instructions gets an identical bridge;
- the arm without instructions also gets an empty `AGENTS.md`, so its import resolves instead of dangling—the fake, like Claude Code 2.1.272, spends an extra turn on a dangling import, and the test requires equal turns in both arms;
- neither the bridge nor the empty file appears in changed files or diff counts;
- an existing `CLAUDE.md` keeps its rules and gains the import, and a `CLAUDE.md` link to `AGENTS.md` is used as-is;
- a `CLAUDE.md` link that points anywhere else is refused rather than written through;
- an unrecognized model, a zero-turn exit, or a missing executable invalidates the experiment instead of becoming a scored failure;
- `contexttest doctor` warns about the bridge and about a base-ref `CLAUDE.md` whose rules reach the baseline;
- an agent that reads nothing produces a `doubtful` delivery warning and label.

Isolation is verified the same way. The adapter tests pin the exact flags (`--strict-mcp-config --setting-sources project,local` for Claude Code, `--ignore-user-config` for Codex), and the fake agent confirms they arrive while project instructions still do. On Claude Code 2.1.272 those flags cut per-request input in a canary from about 51,000 to about 27,600 tokens, with the `CLAUDE.md` treatment still delivered.

Isolated Claude Code trials also run with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, because auto-memory is keyed by repository and every trial worktree belongs to the same one: without it, all trials share one memory directory, a channel from one arm to the other. Live trials showed agents finding and trying to use that directory. The adapter tests require the variable with `environment.inherit` false and true, require it to override an inherited or configured value, and require nothing to be added without isolation or for Codex; the fake agent reports the value it received, so the end-to-end tests check that every arm actually ran with it, and that reports record it in each variant's `invocation.env`. That 2.1.272 honors the variable comes from its documentation and the coordinator's canary, not from this suite.

A future agent release could change which files it loads. The fake cannot detect that, so every report also runs a passive delivery check over recorded token usage. [`test/stats.test.mjs`](../test/stats.test.mjs) pins it to the pattern a real failed experiment produced—about 500 bytes of instructions, 51,177 versus 51,202 input tokens over three turns—which must be labeled `doubtful`, and checks that noisy or missing usage yields `unknown` rather than a false alarm. The check can raise doubt; it cannot prove delivery. A periodic canary run against the real agent remains the strongest evidence.

## Demonstration golden files

`npm run demo:update` regenerates every committed example from real detached-worktree trials, then normalizes machine-specific metadata, paths, and timing (every arm gets the same durations; agent and test output are otherwise kept as produced) and re-derives every number with the engine's own analysis functions.

The [calculator JSON](../examples/calculator/output/report.json) and [HTML](../examples/calculator/output/report.html) come from six trials. A test requires mock-provider labeling, the expected 0% versus 100% task outcome, three valid pairs, no local home or temporary worktree paths, and byte-for-byte equality between the checked-in HTML and the reporter's rendering of the JSON.

The [ablation JSON](../examples/ablation/output/report.json) and [HTML](../examples/ablation/output/report.html) come from twelve trials. A test requires one shared full arm, the Public API section reading `helps` and the other two `no clear effect`, early evidence, no invented duration effect, portable paths, and byte-for-byte HTML regeneration.

The [aggregate JSON](../examples/aggregate/output/report.json) and [HTML](../examples/aggregate/output/report.html) pool two further calculator runs whose complete reports are committed beside it. A test requires six pooled pairs, convincing pooled evidence from two early runs, no warnings, and that each source is present. A final test walks every committed `report.json` under `examples/` and requires portable paths and byte-for-byte HTML regeneration for all of them.

## Security verification

The tests exercise known high-risk boundaries: symlink traversal (including through an existing `CLAUDE.md`), state-directory escapes, unsafe cleanup targets, command interpolation avoidance, secret-value redaction, process-group timeouts, malformed configs, GitHub multiline output escaping, and diagnostic truncation.

These checks reduce known failure modes; they do not make an autonomous process safe. The agent still operates with the permissions of its containing machine. See [SECURITY.md](../SECURITY.md).

## Release evidence

A release is accepted only when:

- the working tree matches the reviewed commit;
- all local checks and clean-install smoke pass;
- the deterministic demos produce the expected outcomes;
- the npm vulnerability audit has no findings;
- Node 20.11.0/20/22/24 and Action smoke jobs are green on the merged commit;
- the tag names the `package.json` version (the release workflow refuses otherwise);
- the release workflow packs the archive, attaches it and its SHA-256 digest to the GitHub Release, and writes the release notes from the CHANGELOG section for that version.

Releases up to 0.3.2 were made by hand, and only 0.3.2 carries an archive. The package is not on npm. When npm publishing is enabled, a clean install of the published package should be verified against the registry after publication; a local tarball cannot stand in for that check.

## Honest limits

Tests cannot prove that every Git version, filesystem, agent release, model, network state, or repository shape behaves identically. Claude Code's auto-memory is keyed by repository, so without isolation all trials share one memory directory; isolation disables it with an environment variable, and a future release could rename or ignore that variable. In particular, a canary on Claude Code 2.1.272 showed that a `CLAUDE.md` import of a missing file is not an error, but the model notices it, remarks on it, and uses an extra turn. ContextTest therefore never leaves the import dangling: the arm without instructions gets an empty `AGENTS.md`. Whether a future release treats an empty imported file differently from no file at all is not something these tests can know. The provider CLIs and models evolve independently. ContextTest therefore records runtime metadata, exposes raw trial evidence, avoids claiming universal model quality, and recommends replication for important decisions.
