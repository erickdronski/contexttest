# Which instructions help a coding agent?

A service business exports booking events. Fix a revenue bug, add a meaningful
test and refactor a deposit calculation. Compare the same three tasks with no
project instructions, a [handwritten file](handwritten.md) and [AgentSmith
output](generated.md). Read the [prediction](HYPOTHESIS.md) before the results.

## Live Codex result · December 11, 2026

All 18 changes passed. With this model and these explicit prompts, the three
tasks left no room to improve the pass rate. The [original prediction](HYPOTHESIS.md)
also expected extra guidance to raise input usage. Observed input per accepted
change was lower in the generated arm. This small run cannot establish a
savings rate or explain the difference.

| Project instructions | Fix | Tests | Refactor | Input tokens per acceptance | Output tokens per acceptance |
|---|---:|---:|---:|---:|---:|
| None | 2/2 | 2/2 | 2/2 | 78,806 | 662 |
| Handwritten | 2/2 | 2/2 | 2/2 | 78,718 | 605 |
| AgentSmith | 2/2 | 2/2 | 2/2 | 60,213 | 517 |

Every paired comparison had six ties, exact and Holm-adjusted p = 1. Codex CLI
0.156.1 ran `gpt-6-astra`. Input counts include cached tokens. The provider did
not report USD. A pass means the programmed assertions succeeded. The trials
do not prove equivalence or human acceptance. A useful follow-up would include
ambiguous tasks with conventions absent from the prompt.

[Trial data](codex-2026-12-11.json) · [Harness at collection](https://github.com/erickdronski/contexttest/tree/38ff4b0de9fcdc0e14c6be1750397973ee103e20) · [Design committed before collection](https://github.com/erickdronski/contexttest/tree/431ab9a5e540f6929fccda01472dd7d7a568616a/examples/instruction-benchmark)

The release recomputed the summary from the recorded trials. The fixture,
prompts, grader and outcomes stayed fixed. The AgentSmith v0.4.0 tag regenerated
the same instruction bytes. To read the evidence without running trials, use
the CLI from the root of this repository.

```sh
contexttest report examples/instruction-benchmark/codex-2026-12-11.json --output recorded.html
```

## Try the graders without a model

With Git and Node 20.11 or newer, use the installed CLI from any directory.

```sh
contexttest benchmark --json > booking.json
contexttest report booking.json --output booking.html
```

From a clone, substitute `node src/cli.mjs` for `contexttest`. Open
`booking.html`. Expect nine passing patches. The offline run applies [known
solutions](offline.mjs) in every arm. This checks the harness and makes no
claim about model performance. Running `contexttest benchmark` without
`--json` prints the results directly.

## Understand the checks

The [starting project](fixture/) passes its own tests while failing all three
[independent checks](grade.mjs). Each attempt gets a fresh detached checkout of
the same fixture commit. The prompt, grader and alternative instructions stay
outside its history. The worktree contains only that arm's instructions.

| Task | What has to work |
|---|---|
| Revenue bug | Only the most recent event per booking counts. A cancellation removes revenue and rebooking restores it. Frozen event arrays must work. |
| Test addition | The tests pass on the original code and fail by assertion on both a blank-ID defect and a trimming defect. |
| Refactor | Outputs, named exports, exceptions and rounding behavior survive. A structural check counts one integer guard and one rounding call. |

All three require an actual change to the requested file, clean agent exit
and a passing visible suite. The structural check is deliberately narrow.
An accepted change passes the programmed checks and still needs human review.
These tasks use [fixed prompts](tasks.json). Treat the disposable worktrees
as file separation only. Generated code and tests run locally with your
permissions. Use a trusted, disposable environment.

## Run a live comparison

Live trials consume provider usage. Sign into the provider CLI and select an
available model ID. One attempt runs nine trials. Two run 18, with each of the
six arm orders used once. The limit is ten attempts. Trials run sequentially
with a five-minute timeout per agent. The first provider startup failure
invalidates the batch. A CLI that omits costs yields a blank USD rate.

```sh
contexttest benchmark --live codex --model YOUR_MODEL_ID --attempts 2 --json > live.json
contexttest report live.json --output live.html
```

For Claude Code, substitute `--live claude` and a Claude model. Its isolated
mode disables automatic memory and writes the chosen text to `CLAUDE.md`.
Codex uses `AGENTS.md`. Both providers run with the standard ContextTest
isolation flags. Global policies, credentials and machine state may still
influence results. Instruction hashes record the supplied bytes. They cannot
prove the model used each rule.

The paired tests compare successes within the same task and attempt. Holm
adjustment accounts for all three comparisons. With few pairs the primary
evidence is the task breakdown. A tie on easy work can reflect a ceiling
effect. Usage per accepted change divides all measured usage, including failed
attempts, by the number of passes. Missing usage or no passes yields a dash.
Provider-reported token counts can include cached input.

## Recreate the generated arm

Using [AgentSmith at the audited revision](https://github.com/erickdronski/agentsmith/tree/2e71fba310046d716705e9ff3418d774b450c18a)
from this directory, run the following.

```sh
agentsmith fixture --min-confidence certain --skip history --skip layout > candidate.md
git diff --no-index generated.md candidate.md
```

The benchmark bundles a fixed copy for reproducibility. Regenerating is optional.
