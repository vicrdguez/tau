---
description: Write the project checks that Keel proves before a build.
---

# Project checks

Find the project's documented gate in AGENTS.md and the README. Check flake apps, Makefile targets, package scripts and CI workflows for the commands they use. Prefer the documented commands over inventing new ones.

Cover lint and tests. Include the build if neither one runs it. Leave out long or flaky end-to-end suites unless the project documents them as its gate.

Submit the JSON file with `checks({ file })`. Give each command a distinct `id`, an `argv` array with the executable and its arguments, and a generous `timeoutMs`. The server may run under launchd with a minimal PATH. Use absolute paths for tools it might not find, such as `/nix/var/nix/profiles/default/bin/nix`.

Keel proves the file on the pinned project tree before using it. Fix a bad command and submit again. If the project is already failing, note the evidence in the design or file a finding.
