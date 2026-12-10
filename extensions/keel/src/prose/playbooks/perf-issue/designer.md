---
description: The designer's part of the perf-issue playbook.
---

**You own the measurement story and the design of the fix.** The coordinator plans and runs the build.

1. Capture a baseline trace. Vet the baseline, and each later number, with the `benchmark-checklist` playbook.
2. Use the `how` playbook to ground hypotheses. Don't claim a perf ceiling without running it first.
   Try the performance mantras in order, cheapest first:
   1. Don't do it. Stop work whose result nothing uses rather than cheapening it.
   2. Do it, but don't do it again.
   3. Do it less.
   4. Do it later.
   5. Do it when they're not looking.
   6. Do it concurrently.
   7. Do it cheaper.

   When an earlier mantra meets the target, stop.
3. Design the fix from the trace. If it crosses a function boundary, run the `architect` playbook first.
4. Write the design as `design-guide` describes, with the baseline number, the target and how the build measures the result. Do not split the work into slices or estimate it.

**Reply:** the design, proposed with `propose`, with the baseline number and the artifact path.
