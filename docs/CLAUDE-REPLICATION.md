# Rerun the four Claude experiments

The [original study](https://github.com/erickdronski/contexttest-findings) predates isolation of Claude Code auto memory. Its October observations remain historical. A new run can check whether the effects persist with memory disabled.

From a ContextTest clone, with Git, Node 20.11+ and Python 3 available, prepare a separate, disposable checkout.

```sh
git clone https://github.com/erickdronski/contexttest-findings.git ../pinned-findings
git -C ../pinned-findings switch --detach af742fce8090abdc83be08bfacc0a1cb41e7ee0a
node scripts/replicate-claude.mjs ../pinned-findings
```

The default command reads the pinned experiments, validates their designs and prints the trial budget. It makes no model calls. Both currency studies run twice. Each scope study runs once. Every batch has five pairs, giving 60 trials in total.

The following command **uses live provider quota**. Run it only in a trusted environment with the Claude CLI signed in and access to `claude-opus-5`. Each trial runs generated code. The original setup script removes the answer files in a disposable worktree. The agent can still inspect Git history or adjacent fixtures. It is possible for a task to pass by discovering an example elsewhere.

```sh
node scripts/replicate-claude.mjs ../pinned-findings --live
```

The runner uses Git objects from the original commit for task prompts, assertions, fixture code and instruction bytes. It keeps the original model, five paired attempts and two concurrent jobs per batch. It restricts environment inheritance and disables auto memory. A new CLI version can differ from the historical one. The installed version must stay constant within the rerun.

Check the printed output directory under `.contexttest/`. Each run has its own evidence. Pooling stays within the repeated studies. The script writes `complete.json` only after it verifies all six batches, including native instruction assignment, the memory flag, CLI consistency, attempt identities and positive model use in every trial. An authentication problem, incomplete usage or interrupted batch cannot supply a completed replication. Review the trial results and warnings even after these checks pass.

Raw reports can contain private paths and transcripts. Use the [current export tool](https://github.com/erickdronski/contexttest-findings/blob/main/tools/publish_report.py) in a separate current checkout and inspect both outputs before sharing. Document any CLI or provider changes and retain the historical results.
