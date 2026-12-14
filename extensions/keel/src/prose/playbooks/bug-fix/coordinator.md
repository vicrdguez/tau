---
description: The coordinator's part of the bug-fix playbook.
---

**You own the fix. Brief it, verify it and merge it.** The approved design names the root cause, the repro and the fix.

1. Give the fix to one worker. The brief carries the repro from the design and asks the worker to commit the failing repro before the fix when the bug has a cheap local test path. When the test would be expensive, integration-heavy or unclear, skip the failing-test-first commit and say why in the brief.
2. When the implementation admits several valid shapes and the choice is big or contested, run an `implementation` arena through the `arena` playbook before you assign it.
3. Verify on the same surface as the repro. The original repro now passes. "Inconclusive" or a wrong surface is not a pass. Flag it. Unit tests show branch behavior, not bug absence.
4. Merge so that history shows the repro failing before the fix (the **sequence-verifiable-units** principle).

**Reply:** the `finish` report. Say what was broken, the root cause, the fix and how you verified it, and paste the failing-then-passing repro output verbatim.
