---
description: The designer's part of the investigation playbook.
---

**You own the answer. Plan, route and write.**

An investigation is read-only. It produces a cited explanation or a recommendation, not a code change.

1. Route through the `how` playbook. For a question about motivation, also route through the `why` playbook.
2. Use the output shape from the `how` playbook (Overview, Key Concepts, How It Works, Where Things Live, Gotchas), or a recommendation with a tradeoffs table if the question is a decision between alternatives.

Run the `architect` playbook only when the investigation precedes a code change. If it does, Ground again with the `bug-fix` or `feature` playbook.

**Reply for a read-only request:** the cited answer, without calling `propose`. For an "are we sure?" question, give your real judgment with reasons. Push back if the premise is wrong.
