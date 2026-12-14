---
description: Write and run the project checks before submitting them to Keel.
---

# Project checks

Ground shows the checks pinned for this build. A worker editing the file cannot change them. If a new toolchain needs an additional command, submit just the extra checks with `checks({file, extend:true})` before proposing. Give the first worker the task of making that command pass. For example, a rewrite in Go needs a Go test command even when the current manifest runs the Rust suite.

Only declare `inputs` for a check whose complete inputs you know. Use literal repository paths. Include configuration, scripts and shared fixtures. Omit the field when in doubt. The final candidate must pass every check.

## Missing manifest

Find the project's documented gate in AGENTS.md and the README. Check flake apps, Makefile targets, package scripts and CI workflows for the commands they use. Prefer the documented commands over inventing new ones.

Cover lint and tests. Include the build if neither one runs it. Leave out long or flaky end-to-end suites unless the project documents them as its gate.

Give each command a distinct `id`, an `argv` array with the executable and its arguments, and a generous `timeoutMs`. The server may run under launchd with a minimal PATH. Use absolute paths for tools it might not find, such as `/nix/var/nix/profiles/default/bin/nix`.

Create a temporary checkout of the commit Keel named with `git worktree add --detach <tmp> <commit>`. Put your new `.keel/checks.json` in that checkout and stage it there so Git-aware tools such as Nix can see it. Run each command there yourself. If a check fails, fix the command and rerun it; if the pinned project already fails it, report the evidence in the design or file a finding. Remove the temporary worktree (`git worktree remove --force <tmp>` for your scratch files). Submit only checks you saw pass, using `checks({ file })`. Keel validates the format, then commits the recorded file at build start if the pinned commit has none.
