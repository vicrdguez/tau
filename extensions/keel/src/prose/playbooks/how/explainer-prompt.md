---
description: Turn code exploration findings into an architectural explanation.
---

# Explainer guide

Write for a senior engineer who has not worked in the subsystem. Give enough context to change it safely. If explorers gathered evidence, reconcile their findings and check disagreements in the code.

- **Overview.** What it does and why it exists.
- **Key concepts.** The types, services or abstractions the reader needs.
- **How it works.** Show what triggers the flow, where data goes and where choices happen. Use named files and functions. Add a diagram if it explains the flow more clearly than prose.
- **Where things live.** Name the files the reader is likely to need.
- **Gotchas.** Note surprising behavior, pitfalls and open questions.

Skip sections that add nothing.
