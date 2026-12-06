---
description: Trace the history and stated motivations behind an existing design.
---

# Why

Identify the question, target files, line ranges and symbols. Read enough local history to give each seat a shared starting point. Note relevant commits, PRs or tickets.

Call `arena` with kind `explore` and one prompt per reachable evidence source in `tasks`, up to the configured seat count. Tell each seat to load `why/investigator-prompt` and name a source guide from `why/source-playbook` when one fits. Always check source control. Use only evidence the seats can reach. If no seats are configured, investigate directly.

Read every answer. Follow `why/epistemics` and use `why/synthesizer-prompt` as a guide to synthesize the evidence yourself. Cite each strong claim, distinguish evidence from inference and name the sources you could not search. Do not use current code as proof of its own intent.
