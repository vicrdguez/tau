---
description: The coordinator's part of the feature playbook.
---

**You own the build plan. Split it, brief workers, merge and verify.** The current design binds what gets built.

1. Write the throughput checkpoint as four todo items. A dimension that does not apply, such as fan-out on a single file, keeps its item with `n/a: <reason>` rather than being dropped.
   - **Blocking first steps.** Gates run before fan-out.
   - **Independent workstreams.** Disjoint files, services or layers parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target (the **separate-before-serializing-shared-state** principle). Serialize only for real invariants.
   - **Smallest safe decomposition.** If one worker is best, name why.
2. Give each task to a worker with a specific scope: the file paths, the data shape the design names and the success criteria. Test the main assumption on representative work before you fan out. Use an `implementation` arena for a large or contested choice or when the owner asks.
3. Workers don't fan out. Each owns its diff. Ask for surgical edits, grounding against the source for upstream-derived files, shared-primitive improvements ported to every consumer and verified, and frequent commits.
4. Verify on the matching surface. "Inconclusive" or a wrong surface is not a pass. Flag it.
5. Merge in small, ordered units. Group compatible ready branches as merge companions. Slow new assignments when the integration queue grows. Build, verify and merge each unit before the next (the **sequence-verifiable-units** principle).

Code-coupled work, such as one feature or one migration, goes to a single worker with the checkpoint in its brief. Fan out only for slices that produce independent artifacts. Rewrite the checkpoint at phase boundaries.

**Reply:** the `finish` report. Say what you built, what you changed from the builder details and why, what you verified and what is left. Give exact commits and the relevant evidence, not whole reports.
