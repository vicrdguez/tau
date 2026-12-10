---
description: The coordinator's part of the perf-issue playbook.
---

**You own the numbers after the fix. Brief it, measure it and verify it.**

1. Give the fix to a worker with the baseline, the target and the measurement the design names. Read the diff.
2. Capture a post-fix trace on the same surface and with the same procedure as the baseline. Verify each attempt before trying the next (the **sequence-verifiable-units** principle).
3. Parse and compare the artifacts, for example JSON loaded into SQLite and then diffed. Vet each number with the `benchmark-checklist` playbook. "Inconclusive" or a wrong surface is not a pass. Flag it.

**Reply:** the `finish` report. Give the baseline number, the post-fix number, the delta and the artifact path.
