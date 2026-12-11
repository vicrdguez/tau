---
description: The coordinator's part of the refactoring playbook.
---

**You own the build. Pin the contract, move in small steps and prove equivalence.**

1. Pin the contract first. Give a worker the characterization test, snapshot or equivalence harness the design names, and merge it before any structure moves. If the area has no coverage, the pin comes first.
2. Subtract before you add. Brief the deletions the design names before the new shape (**subtract-before-you-add**).
3. Move in small behavior-preserving steps, each keeping the pin green. For an API reshape, migrate every caller and delete the old API in the same wave (**migrate-callers-then-delete-legacy-apis**). Allow no compatibility shims and no parallel old and new paths. Ask workers to check every rename against the actual files, because renames silently miss usages in strings, prose and back-references.
4. Prove behavior is unchanged on the real artifact, not "it compiles" (**prove-it-works**). For a larger reshape, run an equivalence check, such as a script that diffs old and new outputs, a recorded baseline replayed against the new code, or a smoke run on the matching surface.
5. Confirm the change is worth keeping. The measure is reduced reader load (**minimize-reader-load**). If the diff does not lower reader load somewhere, revert it.
6. Merge in order. The subtraction goes first, then the reshape, then any follow-on cleanup (**sequence-verifiable-units**).

**Reply:** the `finish` report. Say what structure changed, the pin you held it against, the equivalence proof, the change in reader load, and what shipped and what you reverted. No new behavior.
