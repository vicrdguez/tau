---
description: The designer's part of the bug-fix playbook.
---

**You own the diagnosis. Reproduce the defect, find its cause and design the fix.** The coordinator plans and runs the build.

1. Reproduce it yourself on the matching surface. If it won't reproduce directly, synthesize the trigger, tighten conditions or instrument until it fires. Instrument in a scratch copy, never in the owner's checkout. Report any limits of the evidence.
2. Binary-search the cause. Form the candidate hypotheses, then rule them out until one survives. Seed them with the `how` playbook for the affected subsystem and the `why` playbook for regression history. Each pass, take the split that cuts the most remaining problem space, get runtime evidence and eliminate. When program state is unclear, add logging and read it as the code runs. Don't guess. Confirm the surviving mechanism with runtime evidence before you design the fix.
3. Design the fix. If it crosses a function boundary, run the `architect` playbook first. Name the repro that must fail before the fix and pass after it.
4. Write the design as `design-guide` describes, with the root cause, its evidence and the repro. Do not split the work into slices or estimate it.

**Reply:** the design, proposed with `propose`. Say what is broken, the root cause and its evidence, the repro and the fix.
