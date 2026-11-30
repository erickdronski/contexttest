# Architecture

ContextTest is a local-first experiment runner for repository instructions. It is deliberately a small orchestration layer around Git, a coding-agent CLI, deterministic assertions, and a pair of reports.

The central guarantee is comparability: for a given task and attempt, both instruction variants start from the same committed source and receive the same prompt. The instruction file is the treatment; everything else should stay fixed.

## System map

```mermaid
flowchart LR
  C["contexttest.json"] --> V["Configuration validation"]
  V --> R["Experiment runner"]
  G["Committed Git ref"] --> R
  R --> P["Paired trial scheduler"]
  P --> W1["Detached worktree: baseline"]
  P --> W2["Detached worktree: candidate"]
  I1["Disabled or baseline instructions"] --> W1
  I2["Candidate instructions"] --> W2
  W1 --> A1["Coding-agent adapter"]
  W2 --> A2["Coding-agent adapter"]
  A1 --> E1["Deterministic assertions"]
  A2 --> E2["Deterministic assertions"]
  E1 --> S["Paired statistics"]
  E2 --> S
  S --> J["report.json"]
  S --> H["report.html"]
```

## One trial, step by step

```mermaid
sequenceDiagram
  participant CLI as CLI / GitHub Action
  participant Engine as Experiment engine
  participant Git as Git
  participant Agent as Agent adapter
  participant Checks as Assertions
  participant Report as Reporter

  CLI->>Engine: validated config + repository root
  Engine->>Git: resolve task ref to commit
  Engine->>Git: create detached worktree
  Engine->>Git: apply exactly one instruction variant
  Engine->>Git: bridge it for agents that read another file
  Engine->>Engine: run setup commands
  Engine->>Git: snapshot post-setup baseline
  Engine->>Agent: same task prompt, isolated cwd, safe env
  Agent-->>Engine: exit status, output, usage
  Engine->>Checks: files, diff, output, command checks
  Checks-->>Engine: pass/fail evidence
  Engine->>Git: remove temporary worktree
  Engine->>Report: aggregate paired trials
  Report-->>CLI: terminal verdict + JSON + HTML
```

Setup happens before the trial baseline is recorded, so dependency installation or fixture generation is not attributed to the agent's changed-file and diff metrics. Changed files and diff lines are measured from that baseline commit to the final working tree, untracked files included, so work an agent commits counts the same as work it leaves uncommitted; the trial records `headMoved` when the agent committed, reset, or checked out. A rename counts as the old path removed and the new path added.

The bridge step exists because agents load different files on their own. Claude Code reads `CLAUDE.md`, not `AGENTS.md`, so for an `AGENTS.md` treatment every Claude Code arm—with or without instructions—gets the same `CLAUDE.md` import line. An arm without instructions gets an empty `AGENTS.md` as well, so the import resolves to nothing rather than to a missing file the agent might go looking for. Like the instruction file itself, the bridge and that empty file are part of the trial baseline, not of the agent's change. An agent that exits before its first turn, or an executable that cannot start, is an infrastructure failure: the experiment is invalidated instead of scoring a run that never happened.

## Components and responsibilities

| Component | Responsibility | Important boundary |
|---|---|---|
| `src/cli.mjs` | `init`, `doctor`, `run`, `ablate`, `aggregate`, and `report` commands | Converts user input into validated engine calls and stable exit codes; refuses value flags without values |
| `src/lib/config.mjs` | Discovery, starter config, structural and safety validation, per-variant agent resolution | Rejects malformed or unsafe experiments—including unknown variant keys—before paid agent runs |
| `src/lib/engine.mjs` | Run preparation, scheduling, worktree lifecycle, pairing, artifact assembly | Alternates arm order by attempt, optionally shuffles blocks by seed, and invalidates infrastructure failures |
| `src/lib/sections.mjs` | Splitting an instruction file at one heading level; removing exactly one section | Pure text functions; byte-exact reconstruction |
| `src/lib/ablation.mjs` | Ablation planning, budget, shared full arm, per-section effects | Reuses the engine's scheduler and trial executor—no second worktree lifecycle |
| `src/lib/git.mjs` | Commit resolution, detached worktrees, variant application, delivery bridges, diff metrics | Refuses unsafe deletion and path/symlink escapes, including through an existing `CLAUDE.md` |
| `src/lib/adapters.mjs` | Codex, Claude Code, custom-command, and mock execution; which instruction files each agent reads; runs that never started | Spawns argument arrays directly; no shell interpolation |
| `src/lib/assertions.mjs` | Executable, filesystem, path, diff, and output checks | A task passes only when the agent and every assertion pass |
| `src/lib/stats.mjs` | Summaries, Wilson intervals, paired exact test, treatment-delivery check, verdict | Exposes uncertainty instead of collapsing evidence into one opaque score; withholds confident labels when the treatment may not have arrived |
| `src/lib/aggregate.mjs` | Compatibility checks, pooled paired analysis, per-run breakdown, heterogeneity | Refuses mismatched variants, tasks, or repeated runs; never writes over a source report |
| `src/lib/reporter.mjs` | Terminal, standalone HTML, and report regeneration for every report kind | Escapes embedded data; refuses unknown kinds and newer schema versions; reports remain portable files |
| `src/lib/interrupt.mjs` | SIGINT and SIGTERM handling around a run | The first signal stops every agent, setup, and assertion process group and lets the engine remove worktrees; a second exits at once |
| `src/lib/resume.mjs` | The journal (`trials.jsonl`) and resume state (`resume.json`) of a run in progress; `--resume` checks | Refuses to resume a run whose configuration, instructions, agent version, or ContextTest version changed; keeps only complete pairs |
| `src/lib/report-check.mjs` | Structural checks on a report read back from disk | Refuses incomplete reports and flags stored summaries that disagree with the stored trials |
| `src/action.mjs` | GitHub Action input/output adapter | Parses inputs like the CLI, writes escaped multiline outputs, the job summary, and the reports to `report-dir` |

## Data model

```text
Experiment
├── resolved task refs
├── two variants: an instruction treatment plus the agent that receives it
├── one or more tasks
│   ├── prompt (used at runtime, omitted from reports)
│   └── deterministic assertions
├── N paired attempts per task
│   ├── baseline trial
│   └── candidate trial
└── reports
    ├── aggregate variant summaries, each with its agent
    ├── what differed between the arms: instructions, agent, both, or neither
    ├── task-level summaries
    ├── paired contingency table and exact p-value
    ├── treatment-delivery check from token usage
    └── trial evidence: checks, files, diff, usage, diagnostics
```

The JSON report is the evidence record. The HTML report is a standalone presentation of the same record. The configured prompts and instruction contents are intentionally not copied into either artifact.

## Trust boundaries

A detached worktree protects the developer's working copy from ordinary edits. It is not a sandbox. An autonomous agent can still use its process permissions, network access, credentials, caches, and external tools.

ContextTest reduces accidental exposure by default:

- a minimal inherited environment unless variables are explicitly allowed;
- no shell interpolation for agent, setup, or assertion commands;
- no permission-bypass flags in the default Codex or Claude Code adapters;
- bounded process time and retained output;
- token-pattern and configured-secret redaction before report persistence;
- realpath and symlink checks around state, variants, delivery bridges, assertions, and cleanup;
- infrastructure failures invalidate the experiment instead of becoming false agent failures.

For untrusted code, prompts, models, or MCP servers, put the entire run inside a disposable VM or container. See [SECURITY.md](../SECURITY.md) for the operational threat model.

## Concurrency and pairing

Jobs are generated as `(task, attempt, variant)` tuples. Odd attempts schedule baseline then candidate; even attempts reverse that order. With `trials.seed` (or `--seed`), the `(task, attempt)` blocks run in a reproducible random order—a seeded mulberry32 generator and a Fisher–Yates shuffle—while each block keeps both variants back to back and the alternation by attempt. The pool limits simultaneous trials to the configured concurrency. This reduces systematic ordering bias, but it cannot remove provider drift or shared-cache contention.

Statistical pairing is by task name and attempt number—not by completion order. The exact paired test considers only disagreements: cases where one variant passes and the other fails.

## Interrupts and resuming

Every task's ref is resolved to a commit once, before the first worktree exists, and every trial starts from that commit, so a branch that moves during a long run does not change the experiment halfway through. A run writes `resume.json` (its kind, configuration digest, task commits, instruction digests, agent versions, and options) into its report directory when it starts, and appends each scored trial to `trials.jsonl` as it finishes. On SIGINT or SIGTERM, `src/lib/interrupt.mjs` stops every trial process group, the engine starts no new trial, discards the trials that were running, removes the run's worktrees, and names the resume command.

`--resume <run-id>` reloads both files, restores the attempts, seed, and options the run started with, and refuses if the configuration digest, an instruction digest, an agent's `--version` output, or the ContextTest version differs. It keeps every `(task, attempt)` block whose arms all finished, rewrites the journal to hold exactly those trials, runs the remaining blocks from the recorded commits, and analyzes kept and new trials together in schedule order, so the numbers equal an uninterrupted run with the same outcomes. Both files are removed once `report.json` is written.

## Ablation runs

`contexttest ablate` reuses the same machinery with more than two arms. The planner reads the chosen variant's instruction file through the same containment checks as `applyVariant`, splits it at one heading level, and builds one arm for the full file plus one arm per selected section with that section removed. Every arm is an inline-content variant, so instruction writes and any Claude Code bridge go through the usual path.

```mermaid
flowchart LR
  F["Instruction file"] --> S["Split at level-N headings"]
  S --> A0["Full file"]
  S --> A1["Without §1"]
  S --> A2["Without §2"]
  A0 --> J["Scheduler: (task, attempt) blocks, order reversed on even attempts"]
  A1 --> J
  A2 --> J
  J --> X["Same trial executor and worktree lifecycle"]
  X --> E["Each section paired with the shared full arm"]
  E --> R["Per-section effects + Holm-adjusted p + reports"]
```

Within a task and attempt, all arms run back to back; their order reverses on even attempts so every pair of arms is balanced. The full arm runs once per task and attempt and serves every comparison.

## Aggregation

`contexttest aggregate` reads finished experiment reports; it never runs an agent. After checking that every source compares the same variant names in the same order over the same task set, it renumbers attempts per source so pairing by task and attempt can never join trials from different runs, then calls the same `analyzeExperiment` function the engine uses. Each source is analyzed separately as well, which yields the per-run breakdown and the heterogeneity summary. Differences that might make runs incomparable—configuration, agents, instruction digests, refs, versions—become recorded warnings rather than refusals.

## Extension surfaces

You can extend ContextTest without forking the runner:

- use `agent.provider: "command"` to invoke any non-interactive agent through an argument-array command;
- add task-specific assertions to encode a repository's definition of mergeable;
- consume `report.json` from dashboards or CI policy;
- import the public Node API from `@erickdronski/contexttest` for custom orchestration;
- regenerate HTML from any stored JSON report—experiment, ablation, or aggregate—with `contexttest report`;
- pool reports from several days or commits with `contexttest aggregate`.

The public API exports configuration helpers, the experiment and ablation runners, the section splitter, the reporters, and the paired-statistics functions. The configuration schema is published at [`schema/contexttest.schema.json`](../schema/contexttest.schema.json), and the report format at [`schema/report.schema.json`](../schema/report.schema.json).

## Repository layout

```text
contexttest/
├── src/                       CLI, Action entrypoint, and library modules
├── schema/                    JSON schemas for contexttest.json and report.json
├── test/                      unit, integration, security, and documentation tests
├── examples/calculator/       deterministic zero-token demonstration
├── examples/ablation/         deterministic section-ablation demonstration
├── examples/aggregate/        two committed runs pooled into one aggregate
├── docs/                      architecture, use cases, reports, and experiment playbook
├── scripts/                   lint, package smoke, and example-output tooling
├── action.yml                 GitHub Action contract
└── README.md                  product overview and quickest path to value
```

## Design constraints

ContextTest is intentionally not a model-serving platform, prompt registry, tracing backend, or security sandbox. It has no account system, database, telemetry collector, or hosted control plane. That keeps the causal surface small and makes an experiment reproducible from a Git commit, a config file, and an authenticated agent CLI.
