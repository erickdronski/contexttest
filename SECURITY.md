# Security policy

## Supported versions

Security fixes are applied to the latest release. Before `1.0`, upgrade to the most recent minor release before reporting a reproducibility issue.

## Reporting a vulnerability

Do not open a public issue for vulnerabilities involving command execution, path traversal, credential exposure, report redaction, or unsafe worktree cleanup.

Use GitHub's private vulnerability reporting feature for this repository. Include:

- Affected version and platform
- Minimal reproduction
- Expected and observed behavior
- Potential impact
- Suggested mitigation, if known

You should receive an acknowledgment within five business days.

## Threat model

ContextTest orchestrates autonomous coding tools that can execute commands. Detached Git worktrees isolate repository changes but do not isolate the host filesystem, network, credentials, or external MCP tools. Worktrees also share the main repository's refs, stash, local configuration, and hooks: an agent can, for example, set `core.hooksPath` so that your next commit runs code it chose. ContextTest snapshots that shared state and the main checkout around each agent run and reports any change as a `shared-state` warning; it does not revert it.

Configured setup and assertion commands are trusted code and execute with the same host-level access as ContextTest. Commands are spawned as argument arrays without a shell, but the executable itself can perform arbitrary actions. Review configuration changes with the same care as workflow changes.

Safe defaults reduce accidental exposure; they do not convert an agent into trusted code. Use an external container or VM when any of these are untrusted:

- Repository content
- Task prompts
- Instruction files
- Agent provider or model
- MCP servers and tools
- Package installation scripts

Avoid passing production credentials to experiments. Prefer short-lived, least-privilege credentials scoped to a disposable environment.

In GitHub Actions, check out the repository with `persist-credentials: false`. Otherwise actions/checkout stores the job token as an HTTP authorization header in the repository's Git configuration, including one entry for every worktree, and every trial agent could read it. ContextTest refuses to run in GitHub Actions while such a header is configured, warns about it elsewhere, and redacts `Authorization:` header values from reports.

ContextTest redacts recognized token formats (including `Authorization:` header values), values stored in secret-named environment variables, and values passed through `environment.allow` from agent and assertion diagnostics. Values in `environment.set` are redacted when their names look secret (containing `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `PRIVATE_KEY`, or `AUTH`, in any case); other configured values are ordinary settings and stay readable. Redaction happens after assertions run, so `stdoutContains` sees what the agent printed. Redaction is defense in depth: inspect generated reports before sharing them, and never use a report as a secret-storage boundary.

Generated state directories and configured file paths are checked for containment and unsafe symlink traversal before ContextTest reads, writes, or removes them. The same checks guard the `CLAUDE.md` bridge written into Claude Code trial worktrees: a `CLAUDE.md` that links anywhere other than the instruction file is refused rather than written through. `contexttest aggregate` writes under the repository's `.contexttest/aggregates` by default, refuses to write into a directory that holds one of its source reports, and never replaces an existing `report.json` or `report.html` that is not a ContextTest report.

`agent.isolate` keeps user-level agent plugins, hooks, settings, and MCP servers out of trials, and disables Claude Code's auto-memory, which every trial of a repository would otherwise share. It reduces accidental exposure; it is not a sandbox. Treat any containment error as a configuration or repository-integrity problem; do not work around it with a broader path.
