---
description: Answer a read-only question about code with evidence or a recommendation.
---

### Investigation

**You own the answer. Plan, route, write.**

Investigation requests are read-only. They produce a cited explanation or a recommendation, not a code change.

1. Route through the `how` playbook. For motivation questions, also route through the `why` playbook.
2. Throughput checkpoint stays one line: `throughput checkpoint: n/a, read-only investigation`.
3. Use the output shape from the `how` playbook (Overview / Key Concepts / How It Works / Where Things Live / Gotchas), or a recommendation with a tradeoffs table if the request is a decision between alternatives.

No PR, no `architect` playbook unless the investigation precedes a code change. If it does, hand back to the user and use the `bug-fix` or `feature` playbook.

**Reply:** the investigation output. For "are we sure?" answers, include your real judgment with reasons. Push back if the premise is wrong.
