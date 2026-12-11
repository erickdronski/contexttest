# A small instruction benchmark for a booking ledger

The baseline has no repository instruction file. The handwritten arm adds
business and scope conventions. The generated arm uses the command evidence
that AgentSmith can derive from the fixture. The prompts already describe
the desired outcomes. I expect similar pass rates, with more input tokens
when instructions repeat details the agent could discover on its own.

The primary outcome is the fraction of changes passing every assertion.
Secondary measures are input and output tokens per accepted change, reported
USD per accepted change when available, elapsed agent time and changed lines.
Count all attempts in the numerator, including failures. With no accepted
changes or missing usage the corresponding rate is unavailable.

Run two attempts per arm and task with Codex CLI 0.156.1, model
`gpt-6-astra`, using 18 isolated worktrees and rotating the order across
all six permutations. Compare the three pairs within task and attempt,
correcting the three exact tests with Holm's method. This is exploratory.
One small project cannot establish effects across repositories. Disclose
ties, provider failures and incomplete runs. The offline exercise validates
the graders only and never contributes observations.
