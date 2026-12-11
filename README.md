<p align="center">
  <img src="assets/contexttest-mark.svg" width="112" alt="ContextTest mark">
</p>

<p align="center">
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/USE-CASES.md">Use cases</a> ·
  <a href="docs/EXPERIMENT-PLAYBOOK.md">Experiment playbook</a> ·
  <a href="docs/REPORTS.md">Read the reports</a> ·
  <a href="docs/VERIFICATION.md">Verification</a> ·
  <a href="examples/calculator/README.md">Deterministic demo</a> ·
  <a href="examples/ablation/README.md">Ablation demo</a> ·
  <a href="examples/aggregate/README.md">Aggregation demo</a>
</p>

<h1 align="center">ContextTest</h1>

<p align="center"><strong>A/B testing for coding-agent instructions.</strong><br>Compare task outcomes, change scope, duration, and reported cost with paired experiments.</p>

<p align="center">
  <a href="https://github.com/erickdronski/contexttest/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/erickdronski/contexttest/actions/workflows/ci.yml/badge.svg"></a>
  <a href="package.json"><img alt="zero dependencies" src="https://img.shields.io/badge/dependencies-0-08775c"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-101828"></a>
  <a href="SECURITY.md"><img alt="Security policy" src="https://img.shields.io/badge/security-policy-08775c"></a>
</p>

---

ContextTest helps teams evaluate instruction changes before making them a
repository standard. It gives Codex or Claude Code the same tasks from the same
Git commit, runs each attempt in a detached worktree, checks deterministic
assertions, and produces a comparison with uncertainty visible.

Use it to investigate whether a rule improves task completion, narrows diffs,
or adds cost without improving the outcome. Results apply to the tasks, agents,
and versions tested; repeated experiments are needed for broader conclusions.

<p align="center">
  <img src="assets/report-preview.svg" width="100%" alt="Illustrative ContextTest report layout; values are not a live-model benchmark">
</p>

*Illustrative report design. Reproducible mock-agent results are linked below.*

**Inspect the workflow before installing:** browse the committed [HTML report source](examples/calculator/output/report.html), inspect its [complete JSON evidence](examples/calculator/output/report.json), or follow the [zero-token demonstration](examples/calculator/README.md) to generate a report you can open locally. This deterministic mock-agent demo validates the pipeline; it is not a measurement of a live model.

For real-agent experiments, see [contexttest-findings](https://github.com/erickdronski/contexttest-findings), including hypotheses, reports, limitations, and a published correction. The [Claude replication guide](docs/CLAUDE-REPLICATION.md) checks all four historical designs offline before any live calls.

The committed **mock-agent demonstration** produces:

```text
                         without        with
Agent                    mock           mock
Task success             0 / 3          3 / 3
Assertion adherence      80%            100%
Median changed files     1              1
Median diff lines        4              4

VERDICT  WITH LEADS
100 percentage-point difference in task success.
Only the instructions differ; both arms use the mock agent.
Evidence: early; 3 paired runs; exact p=0.250.
```

## Why this exists

Repository instructions are executable infrastructure written in prose. They affect which commands agents run, which files they touch, how much context they consume, and whether the result is mergeable. Yet teams commonly review them by eye.

Linters can tell you whether an instruction file is well formed. ContextTest tells you whether it changes behavior.

Use it to answer:

- Is the agent even reading our instruction file?
- Does our new `AGENTS.md` improve task completion?
- Is a long section useful or merely consuming context?
- Does Codex respond differently from Claude Code?
- Did an instruction change broaden diffs or increase cost?
- Do nested repository rules work for the tasks they govern?

See the [use-case and decision guide](docs/USE-CASES.md) for concrete experiment designs, adoption patterns, and the questions this tool cannot answer.


### Where this sits

Generate a baseline instruction file with `agentsmith`, then use ContextTest to
measure whether a proposed change improves task completion.

| Tool | Job |
|---|---|
| [agentsmith](https://github.com/erickdronski/agentsmith) | **Write** the file — derives an `AGENTS.md` from what your repo actually does, and detects drift in CI |
| **ContextTest** | **Test** it — does the change measurably improve task completion? |
| [gtm-skills](https://github.com/erickdronski/gtm-skills) | Go-to-market skills for agents, on a tested arithmetic engine |
| [contexttest-findings](https://github.com/erickdronski/contexttest-findings) | Measured results for common `AGENTS.md` rules, produced with this tool |

## Compare handwritten and generated instructions

All [18 live Codex trials](examples/instruction-benchmark/README.md#live-codex-result--december-11-2026) passed, including the baseline. The example shows how to interpret a tie and compare token use.

Run `contexttest benchmark` to check nine scripted changes on a small booking ledger. The [walkthrough](examples/instruction-benchmark/README.md) covers three tasks, three instruction sets and the separate command for a live model. The graders check revenue after cancellations, whether a new test catches two wrong implementations and whether a refactor preserves the API. Missing cost data stays blank. When a provider reports costs, the rate per accepted change includes unsuccessful attempts.

## How it works

```mermaid
flowchart LR
  C["Config + committed task ref"] --> P["Paired trial scheduler"]
  P --> B["Detached baseline worktree"]
  P --> T["Detached candidate worktree"]
  B --> A["Same agent + same prompt"]
  T --> A
  A --> V["Deterministic assertions"]
  V --> S["Paired statistics"]
  S --> R["Terminal + JSON + HTML"]
```

Each task/attempt pair differs only by its instruction treatment. Setup is recorded before agent-change metrics, variant order alternates across attempts, an optional seed shuffles the order of task/attempt pairs reproducibly, and pairing uses task plus attempt—not completion order. Infrastructure failures invalidate the experiment instead of being counted as model failures.

The [architecture guide](docs/ARCHITECTURE.md) maps every component, lifecycle transition, trust boundary, extension surface, and report field.

## Tested as an evaluator should be

The public suite covers provider contracts, treatment delivery to agents that read different instruction files, all assertion families, statistics, section ablation, report aggregation, report escaping, configuration rejection, secret handling, timeout cleanup, symlink boundaries, concurrent worktree lifecycle, documentation links, golden-report regeneration, clean tarball installation, and the GitHub Action entrypoint.

CI runs the check and installation smoke test on Node 20, 22, and 24, plus an Action-specific end-to-end job. See the [verification and test map](docs/VERIFICATION.md) for the claim-to-test index, exact commands, release gates, and honest limits.

## Quick start

With Git and Node.js 20.11 or newer, try a complete experiment locally. The demo uses a scripted agent and needs no API key or package installation.

```bash
git clone https://github.com/erickdronski/contexttest.git
cd contexttest
npm run demo
```

Open the printed HTML path. The three baseline failures are intentional. Expand one and compare it with a passing trial to see which existing export the agent removed. The paired result (0/3 versus 3/3, p = 0.25) demonstrates the grading workflow.

### Use your own repository

Run the following from the Git repository you want to evaluate. Install and authenticate Codex CLI or Claude Code first. Live attempts use your provider account.

```bash
npx github:erickdronski/contexttest init
```

Installing from the git URL is the supported path today — this is not on npm
yet. When it is published the package name will be `@erickdronski/contexttest`.


Edit the generated `contexttest.json` and `AGENTS.candidate.md`. Replace the placeholder task and `npm test` with a specific change and a check that fails on the original commit. Choose your provider, review the [isolation settings](#keep-your-own-agent-setup-out-of-the-experiment), then run:

```bash
npx github:erickdronski/contexttest doctor
npx github:erickdronski/contexttest run --attempts 1
```

One attempt runs each selected task twice, once per variant. Inspect the first pair before increasing `--attempts` to 5 or more.

ContextTest writes two artifacts under `.contexttest/reports/<run>/`:

- `report.html` — a private, standalone experiment report
- `report.json` — the complete machine-readable evidence record

ContextTest itself requires no hosted account, server, or database and adds no telemetry. Live trials use your configured agent and its authentication. Reports remain local, but failed-run diagnostics can contain source excerpts, paths, or agent output. Inspect them before sharing.

## Make sure the agent actually reads your instructions

An experiment means nothing if the treatment never reaches the agent—and agents do not all read the same file.

| Agent | Loads on its own | With `instructionFile: "AGENTS.md"`, ContextTest… |
|---|---|---|
| Codex | `AGENTS.md` | writes the variant's file; Codex reads it natively |
| Claude Code | `CLAUDE.md` and [conditional `AGENTS.md` support](https://code.claude.com/docs/en/memory#when-claude-code-reads-agentsmd) since 2.1.277 | also writes a `CLAUDE.md` containing `@AGENTS.md` into every arm, so Claude Code imports the file under test; the arm without instructions gets an empty `AGENTS.md` |
| `command` | whatever your agent reads | writes the file; delivery is your agent's responsibility |

Codex gives a nonempty sibling `AGENTS.override.md` [precedence over `AGENTS.md`](https://developers.openai.com/codex/guides/agents-md/). The doctor checks the requested refs. A Codex trial stops before agent execution if that override is still present in its committed setup baseline. To compare the overriding rules, set `instructionFile` to `AGENTS.override.md`. A disabled override can expose the underlying `AGENTS.md` in the baseline. Trials start at the repository root, so verify delivery separately for nested files.

Claude Code 2.1.277 and later can fall back to `AGENTS.md` when project Claude files are absent. Settings and parent directories can change what loads. An explicit import keeps delivery consistent with older versions. With a `CLAUDE.md` treatment, check that removing it in the baseline does not expose other instructions. The bridge is now written into every arm, so only the imported file differs. The arm without instructions also gets an empty `AGENTS.md`, so its import resolves to nothing instead of dangling: a canary on Claude Code 2.1.272 showed that a dangling import is not an error, but the model notices the missing file, remarks on it, and spends an extra turn—which would make "no instructions" a treatment of its own. Reports mark that arm's delivery with `emptyTargetForDisabledArm`. The bridge and the empty file are written before the trial baseline and never count as agent changes. A repository that already has a `CLAUDE.md` keeps it in every arm and gains the import line; `contexttest doctor` warns about this, because those rules also reach your baseline.

For any other file name ContextTest cannot know whether the agent reads it, and both `doctor` and the report say so. ContextTest exits without a verdict when Claude Code rejects the model or reports an error before inference, including authentication and quota errors counted as a turn with no model usage. It also recognizes Codex authentication and quota refusals when the full event stream shows no model work. Pooling rejects older reports when their recorded trials show these failures.

Every report also runs a passive delivery check. Instructions travel with every model request, so the arm with more instruction text should send more input tokens per request—roughly one token per four bytes of difference. When the observed difference is below a quarter of that, the report marks treatment delivery `doubtful`, prints a warning above the verdict, and withholds every confident evidence label. When the agent reports no usage, or usage varies between trials more than the treatment could explain, the check says `unknown` instead of guessing.

### Keep your own agent setup out of the experiment

By default the agent runs with everything installed on the experimenter's machine. Claude Code loads user settings, plugins, hooks, skills, and MCP servers into every trial; Codex applies `~/.codex/config.toml`. That makes results depend on whose laptop ran them, and a large personal setup can dwarf the instruction file being tested.

Claude Code's auto-memory is a channel between trials. It is keyed by repository, and every trial worktree belongs to the same repository, so without isolation all trials—both arms, every attempt—share one memory directory under `~/.claude/projects/`. A memory written in one trial could be read by a later trial in the other arm.

Set `"isolate": true` on the agent:

| Agent | `isolate: true` adds |
|---|---|
| Claude Code | `--strict-mcp-config --setting-sources project,local`: no MCP servers unless the project declares them, no user settings, plugins, or hooks; and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the agent's environment, so no trial reads or writes auto-memory |
| Codex | `--ignore-user-config` |

In a Claude Code canary run, isolation cut per-request input from about 51,000 tokens to about 27,600 and roughly halved cost, while the project's instructions were still delivered. Isolation narrows machine-specific state; it is not a sandbox, and other user-level state such as credentials still applies. The isolation variable is added after the configured environment, so it applies with `environment.inherit` true or false and overrides an inherited or configured value. Every report records the exact command-line flags and isolation variables per variant (with the prompt and worktree as placeholders) and the agent's `--version` output, because agent behavior changes between CLI releases. `contexttest doctor` warns when a Codex or Claude Code experiment is not isolated.

## A complete experiment

```json
{
  "$schema": "https://raw.githubusercontent.com/erickdronski/contexttest/main/schema/contexttest.schema.json",
  "version": 1,
  "project": "payments-api",
  "baseRef": "HEAD",
  "instructionFile": "AGENTS.md",
  "agent": {
    "provider": "codex",
    "timeoutMinutes": 20
  },
  "trials": {
    "attempts": 5,
    "concurrency": 2
  },
  "setup": {
    "commands": [["npm", "ci", "--ignore-scripts"]],
    "timeoutMinutes": 10
  },
  "environment": {
    "inherit": false,
    "allow": []
  },
  "variants": [
    { "name": "without", "disabled": true },
    { "name": "with", "source": "AGENTS.candidate.md" }
  ],
  "tasks": [
    {
      "name": "preserve-public-api",
      "prompt": "Fix pagination when the cursor points to a deleted record.",
      "assertions": [
        { "type": "command", "command": ["npm", "test"] },
        { "type": "allowedPaths", "patterns": ["src/**", "test/**"] },
        { "type": "forbiddenPaths", "patterns": ["src/public-api/**"] },
        { "type": "maxChangedFiles", "value": 8 },
        { "type": "maxDiffLines", "value": 250 }
      ]
    }
  ]
}
```

Variant paths are relative to the configuration file. Task commands and assertion paths run from the repository root inside each trial worktree.

Setup commands run in every fresh worktree before the trial baseline is recorded. Use them for dependencies, generated fixtures, or other preparation that every variant needs. Their filesystem changes are excluded from agent metrics; a setup failure invalidates the experiment instead of counting as an agent failure.

The runner resolves each task ref to a commit and reads the configured instruction sources once at the start. Your local configuration and candidate files can be uncommitted. Product code and test fixtures must be committed to appear in trial worktrees. Changes made by the agent count against the post-setup baseline even if the agent commits them.

## Design an experiment worth trusting

1. Change one instruction idea at a time. A candidate that rewrites everything may win, but it will not tell you why.
2. Choose three to ten tasks that represent recurring repository work: a bug fix, a constrained refactor, a test addition, or a documentation change with executable checks.
3. Write prompts that describe the job, not the expected patch. Both variants must receive exactly the same prompt.
4. Prefer assertions that encode mergeability: targeted tests, allowed paths, protected public APIs, and bounded diffs.
5. Start with one attempt to debug the harness. Move to at least five paired runs for a directional comparison and more when the decision matters.
6. Re-run on another commit or day before turning a result into permanent repository policy.

Historical bugs make strong tasks when you reset to the parent of the fixing commit and write assertions from the regression test. Never include the original fix in the worktree being evaluated.

For a complete workflow—from decision statement through task selection, failure classification, sample sizing, and review checklist—use the [experiment playbook](docs/EXPERIMENT-PLAYBOOK.md).

## Commands

```bash
contexttest init                         # create a starter experiment
contexttest run                          # run every configured task
contexttest run --task pagination        # run one task
contexttest run --attempts 10            # override repetitions
contexttest run --seed 42                # reproducible random task order
contexttest run --keep-worktrees         # retain trial worktrees for debugging
contexttest run --json                   # emit the report as one JSON line
contexttest ablate                       # measure each instruction section's marginal effect
contexttest ablate --dry-run             # print the section outline and run budget only
contexttest aggregate a.json b.json      # pool compatible experiment reports
contexttest doctor                       # verify config, refs, files, tools, and Git state
contexttest report path/report.json      # regenerate the HTML for any report kind
```

Exit codes:

| Code | Meaning |
|---:|---|
| `0` | Candidate leads or there is no clear winner; an ablation completed |
| `1` | Configuration or infrastructure failure |
| `2` | Baseline leads—in a run or a pooled aggregate; useful as a CI regression gate |

## Find out which sections earn their place

A long instruction file costs context on every request, and nobody knows which parts pull their weight. `contexttest ablate` answers that directly: it splits the instruction file at Markdown headings and runs the full file against the file minus each section.

```bash
contexttest ablate --dry-run                       # print the outline and run budget only
contexttest ablate --level 2 --attempts 5          # every level-2 section
contexttest ablate --sections "Testing,Style"      # selected sections, by title or number
contexttest ablate --variant with --seed 7         # ablate a specific variant, shuffled order
```

By default it ablates the variant that has instructions. Content before the first heading at the chosen level is a preamble kept in every arm; deeper headings stay inside their section, and headings inside fenced code blocks are ignored. Removing a section removes exactly its bytes—nothing else in the file changes.

The full arm is shared: each ablation arm is paired with it by task and attempt, with the same alternated ordering as `run`, so a file with *k* sections costs (*k* + 1) × tasks × attempts runs instead of 2*k* × tasks × attempts for separate experiments. ContextTest prints that budget before any agent starts.

For each section the report shows the change in success, assertion adherence, duration, diff size, and cost when the agent reports it (full file minus file without the section), an exact paired p-value, a Holm-adjusted p-value across sections, and the usual evidence labels computed from the adjusted value. A section **helps** or **hurts** only when success or adherence differs; duration and cost are shown as measurements, never verdicts, because a median over a few runs is too noisy to judge on. With few attempts, "no clear effect" means a section is untested, not useless. The report includes section headings but never section bodies.

See the [ablation demonstration](examples/ablation/README.md) and its [committed report](examples/ablation/output/report.html).

## Pool runs as evidence accumulates

Three attempts per variant is early evidence, and rerunning old trials to reach five or ten wastes money. `contexttest aggregate` pools the reports you already have:

```bash
contexttest aggregate runs/2026-10-01/report.json runs/2026-10-06/report.json --out pooled
```

Pairs stay inside their own run—attempts are renumbered per source—so the pooled exact test only counts disagreements between arms that ran side by side. Every source run is also analyzed on its own and shown beside the pooled result, with a heterogeneity summary: when runs disagree on the leader, the report says so instead of letting the average hide it.

Aggregation refuses reports whose variant names, variant order, or task sets differ, and refuses to count the same run twice. Within each source, trial identities must be unique, name their containing variant and a declared task, and form complete pairs with positive integer attempts. It pools—but warns about and records—differences in configuration digest, agent or model, instruction digest, task refs, project, or ContextTest version, because accumulating evidence across commits and days is the purpose. Source diagnostics stay in the source reports; the aggregate keeps compact trials, enough to recompute every number.

See the [aggregation demonstration](examples/aggregate/README.md) and its [committed report](examples/aggregate/output/report.html).

## Compare agents and models

Variants can override the agent. To ask whether Codex and Claude Code respond differently to the same file, give both variants the same instructions and change only the agent:

```json
"agent": { "provider": "codex", "isolate": true, "timeoutMinutes": 20 },
"variants": [
  { "name": "codex", "source": "AGENTS.md" },
  { "name": "claude", "source": "AGENTS.md", "agent": { "provider": "claude", "isolate": true } }
]
```

A variant's `agent` is merged over the top-level agent—`{ "model": "opus" }` changes only the model. Naming a different provider replaces the agent instead, so an executable or command meant for one provider never leaks into another. The validator and schema apply the same rules to variant agents as to the top-level one, and reject unknown variant keys so a typo cannot silently turn the experiment into an A/A test.

Every report shows each arm's agent and states what differed: only the instructions, only the agent (with the providers, models, or setting names that changed), both—which cannot be attributed to either and is flagged as a warning—or nothing at all, an A/A comparison that measures run-to-run noise. Agent-only comparisons skip the token-usage delivery check, because different agents have different prompt overhead. Each agent's `--version` output is recorded, and Claude Code arms still receive `AGENTS.md` through their `CLAUDE.md` bridge.

## Assertions

Every run implicitly asserts that the agent exits successfully. Add deterministic checks for the behavior that matters:

| Type | Purpose |
|---|---|
| `command` | Run an argument-array command and check its exit code or timeout |
| `maxChangedFiles` / `minChangedFiles` | Bound the size of the change |
| `maxDiffLines` | Bound added and deleted lines |
| `allowedPaths` | Require every changed path to match a glob |
| `forbiddenPaths` | Reject changes matching a glob |
| `requiredFile` / `forbiddenFile` | Check filesystem outcomes |
| `fileContains` | Check a specific file for literal text |
| `stdoutContains` / `stdoutNotContains` | Check the agent's final output |

ContextTest supports `*`, `**`, and `?` in path globs.

Give command assertions a safe display label when their arguments contain sensitive or noisy values:

```json
{ "type": "command", "label": "unit tests", "command": ["npm", "test"], "timeoutMinutes": 10 }
```

## Agent providers

### Codex

```json
{ "provider": "codex", "model": "optional-model", "isolate": true, "timeoutMinutes": 20 }
```

ContextTest uses `codex exec --ephemeral --sandbox workspace-write --json`. It never passes Codex's sandbox-bypass flag.

### Claude Code

```json
{
  "provider": "claude",
  "permissionMode": "acceptEdits",
  "maxTurns": 30,
  "isolate": true,
  "timeoutMinutes": 20
}
```

ContextTest uses non-interactive print mode. `acceptEdits` is the default; bypassing permissions requires an explicit configuration change and is strongly discouraged outside an external sandbox. Claude Code reads `CLAUDE.md`, so an `AGENTS.md` treatment is delivered through a `CLAUDE.md` import; see [Make sure the agent actually reads your instructions](#make-sure-the-agent-actually-reads-your-instructions).

### Any command

```json
{
  "provider": "command",
  "command": ["my-agent", "run", "--cwd", "{cwd}", "--prompt", "{prompt}"]
}
```

Arguments are spawned directly—not passed through a shell. `{cwd}` and `{prompt}` are substituted as complete arguments.

## GitHub Action

```yaml
name: Agent instruction regression
on:
  pull_request:
    paths:
      - AGENTS.md
      - contexttest.json

jobs:
  contexttest:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: 20
      - uses: erickdronski/contexttest@v0
        id: experiment
        with:
          attempts: 5
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: contexttest-report
          path: contexttest-report/
```

Authentication must be configured for the selected agent in your workflow. ContextTest intentionally does not invent or persist credentials.

## Safety model

Running an autonomous coding agent executes model-generated actions. A Git worktree protects your working copy from accidental edits, but it is not a security boundary.

ContextTest therefore:

- Uses detached worktrees and removes them after each run
- Never enables permission or sandbox bypass by default
- Offers `agent.isolate` to keep user-level agent plugins, hooks, settings, MCP servers, and Claude Code's shared auto-memory out of trials
- Strips environment variables except a small runtime allowlist
- Requires explicit opt-in for API keys and other credentials
- Redacts common token formats and allowlisted secret values from reports
- Redacts agent output and assertion-command diagnostics before they enter reports
- Avoids shell interpolation for agent and assertion commands
- Bounds retained output and subprocess runtime
- Refuses to delete paths outside its generated worktree directory

For untrusted repositories, prompts, models, or MCP servers, run ContextTest inside a disposable VM or container. Read [SECURITY.md](SECURITY.md) before using it in CI with credentials.

Redaction is defense in depth, not a guarantee. ContextTest excludes the configured task prompt from report metadata, but an agent or failing command may repeat sensitive content in its output.

## Interpreting results

Coding-agent behavior is stochastic. One run is a story, not a measurement.

- Each baseline run is paired with the candidate run for the same task and attempt.
- Pass rates include Wilson 95% confidence intervals.
- Pass/fail disagreements use a two-sided exact paired test; the report exposes its p-value instead of hiding uncertainty behind a score.
- `1–2` pairs are labeled anecdotal and `3–4` early regardless of effect size.
- At five or more pairs, a task-success verdict can earn a convincing label at `p ≤ 0.05` or strong at `p ≤ 0.01`. The paired test measures task success. A verdict based on adherence or duration stays directional at most.
- When token usage suggests the treatment never reached the agent, the label is `doubtful` regardless of sample size or p-value.

The verdict is a practical leader, not a universal truth. It first considers a material task-success difference, then assertion adherence, then duration only when success is equal. The report also breaks results down by task so an aggregate win cannot quietly hide a task-specific regression. Tasks should represent real repository work, assertions should be deterministic, and conclusions should be replicated across repositories or task families.

The JSON report records resolved task commits, a configuration digest, runtime metadata, setup count, every trial, and the paired contingency table. It deliberately excludes prompts and instruction contents.

## Experimental limits

Detached worktrees isolate repository changes, not the rest of the machine. Agent accounts, provider availability, network responses, package caches, MCP servers, agent CLI releases, and model versions can all change between runs; `agent.isolate` removes the user-level agent setup, and reports record the agent's version. Concurrency can also introduce shared-cache contention. Use low concurrency for latency comparisons, pin models where providers allow it, keep setup deterministic, set `trials.seed` (or `--seed`) on long runs so drift is not lined up with your task list, and replicate important conclusions on another day.

## Deterministic demo

The repository includes a mock-agent experiment so the complete worktree, assertion, statistics, and reporting pipeline can be tested without spending tokens:

```bash
npm run demo
```

Expected outcome: three baseline trials fail the repository behavior check, three candidate trials pass, and ContextTest produces a paired verdict plus JSON and HTML artifacts.

The complete [calculator walkthrough](examples/calculator/README.md) maps the treatment, fixture, assertions, expected failure, and every output file. `npm run demo:ablate` runs the [ablation demonstration](examples/ablation/README.md): three instruction sections, of which only one changes the mock agent's behavior—and the report finds it. `npm run demo:aggregate` pools two committed calculator runs in the [aggregation demonstration](examples/aggregate/README.md). Its [committed HTML](examples/calculator/output/report.html) and [JSON](examples/calculator/output/report.json) let users inspect the result before running anything.

The mock is only a product demonstration. It is clearly identified as such and must never be presented as evidence about a real model. Maintainers can regenerate every portable golden artifact with `npm run demo:update`; tests require each committed HTML file to match the JSON reporter byte for byte.

## Project status

ContextTest is an early public release. Every report records its kind and schema version; the configuration format may gain additive fields before `1.0`. Current priorities are documented in [ROADMAP.md](ROADMAP.md).

If this solves a real problem for you, run an experiment and share the anonymized result—not just a star. Reproducible examples are the fastest way to make this project trustworthy.

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md). Security issues belong in the private process described in [SECURITY.md](SECURITY.md). The project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

MIT © Erick Dronski
