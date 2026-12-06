---
description: Design, build, and verify new or changed behavior.
---

# Feature

1. Use `how` to trace the affected subsystem before designing.
2. On the review route the designer must run the `architecture` arena before proposing. Use `architect` for the sketch and `design-guide` for the proposal. On the reference route an arena is optional.
3. The coordinator plans which checks run first and which tasks can run independently. Split work to avoid shared writes. Use one worker when that is the smallest safe split.
4. When a task has several valid implementation shapes, the coordinator must run an `implementation` arena before assigning it. Compare choices such as error handling, abstraction or test structure. Assign each worker a clear scope and success criteria. Workers do not fan out. They own their diffs and commit in their worktrees.
5. Verify on the surface the change affects. Inconclusive evidence is not a pass.
6. Keep commits small and ordered. Use the `sequence-verifiable-units` principle.
7. If the design is contested, use `interrogate`. Report what was built, what changed from the approved design and what is left.
